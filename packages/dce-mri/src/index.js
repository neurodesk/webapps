// High-level pure-JS array engine for @neurodesk/dce-mri.

// Generic RepetitionTime may describe a partition train rather than RF excitation spacing.
export function spgrSettings(metadata) {
  const seconds = metadata?.RepetitionTimeExcitation;
  return {
    trMs: Number.isFinite(seconds) ? seconds * 1000 : undefined,
    flipAngleDeg: metadata?.FlipAngle,
  };
}
import { AIF_SOURCES, PARKER_CONSTANTS, buildCsvAif, buildParkerAif, convolveAifAtFrames, integrateAifAtFrames, parkerBloodAif, phi1Phi2 } from './aif.js';
import {
  DEFAULT_BASIS_COUNT,
  DEFAULT_KEP_MAX,
  DEFAULT_KEP_MIN,
  MAX_KTRANS,
  MAX_VE,
  MAX_VP,
  MODELS,
  buildIaucContext,
  buildPatlakContext,
  buildToftsBasis,
  fitExtendedToftsOne,
  fitIaucOne,
  fitPatlakOne,
  fitToftsOne,
  makeLogGrid,
  solveNnls2Gram,
} from './models.js';
import { SIGNAL_MODES, convertVoxelSignal, parseTimingTable, validateSignalParams } from './signal.js';

export const MAX_LABELS = 512;

export {
  AIF_SOURCES,
  DEFAULT_BASIS_COUNT,
  DEFAULT_KEP_MAX,
  DEFAULT_KEP_MIN,
  MAX_KTRANS,
  MAX_VE,
  MAX_VP,
  MODELS,
  PARKER_CONSTANTS,
  SIGNAL_MODES,
  buildCsvAif,
  buildIaucContext,
  buildParkerAif,
  buildPatlakContext,
  buildToftsBasis,
  convertVoxelSignal,
  convolveAifAtFrames,
  fitExtendedToftsOne,
  fitIaucOne,
  fitPatlakOne,
  fitToftsOne,
  integrateAifAtFrames,
  makeLogGrid,
  parkerBloodAif,
  parseTimingTable,
  phi1Phi2,
  solveNnls2Gram,
  validateSignalParams,
};

function meanSd(values) {
  const n = values.length;
  if (!n) return { mean: null, sd: null };
  let sum = 0.0;
  for (let i = 0; i < n; i++) sum += values[i];
  const mean = sum / n;
  let sq = 0.0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    sq += d * d;
  }
  return { mean, sd: n > 1 ? Math.sqrt(sq / (n - 1)) : 0.0 };
}

/**
 * Run DCE-MRI pharmacokinetic analysis over a 4D dynamic MRI volume (`dceData`, indexed `frame * N + voxel`),
 * optional 3D integer mask/atlas (`labels`, length `N`), and optional 3D `T10` map (`t10Data`, ms, length `N`).
 */
export function analyzeDceMri({
  dceData,
  timingRows,
  expectedFrames = null,
  labels = null,
  t10Data = null,
  voxelVolumeMm3 = 1,
  model = 'ExtendedTofts',
  signalMode = 'spgr',
  aifSource = 'parker',
  bolusArrivalS = 20,
  skipFrames = 1,
  baselineFrames = 5,
  baselineFloor = 10,
  trMs = 4.0,
  flipAngleDeg = 14,
  t10Ms = 1500,
  relaxivity = 3.7,
  hct = 0.42,
  doseScale = 1.0,
  kepMin = DEFAULT_KEP_MIN,
  kepMax = DEFAULT_KEP_MAX,
  patlakStartS = 20,
  patlakEndS = 0,
  iaucWindowS = 60,
  minR2 = 0.5,
  enforceVeBound = true,
  basisCount = DEFAULT_BASIS_COUNT,
}) {
  if (!MODELS.includes(model)) {
    throw new Error(`Unsupported DCE-MRI model "${model}". Choose: ${MODELS.join(', ')}.`);
  }
  if (!AIF_SOURCES.includes(aifSource)) {
    throw new Error(`Unsupported AIF source "${aifSource}". Choose: ${AIF_SOURCES.join(', ')}.`);
  }
  if (!Number.isFinite(minR2) || minR2 < 0 || minR2 > 1) {
    throw new Error(`minR2 must lie in [0, 1] (got ${minR2}).`);
  }
  if (signalMode === 'relative' && model !== 'iAUC') {
    throw new Error(
      'Dimensionless relative enhancement (ΔS/S0) is valid only for model-free iAUC. Select Exact SPGR (mM) with verified excitation spacing TR and T10, or Direct concentration (mM), for Tofts or Patlak models.',
    );
  }

  const timing = parseTimingTable(timingRows, expectedFrames);
  const warnings = [];
  if (timing.totalDurationS < 60) {
    warnings.push(
      `Total DCE-MRI scan duration is ${timing.totalDurationS.toFixed(2)} s (< 60 s); verify that time_s is in seconds and not minutes.`,
    );
  }
  const T = timing.frames;
  if (dceData.length % T !== 0) {
    throw new Error(`4D DCE sample count (${dceData.length}) is not divisible by ${T} timing rows.`);
  }
  const N = dceData.length / T;
  if (labels && labels.length !== N) {
    throw new Error(`Mask voxel count (${labels.length}) does not match DCE volume (${N}).`);
  }
  const activeT10Data = signalMode === 'spgr' ? t10Data : null;
  if (activeT10Data && activeT10Data.length !== N) {
    throw new Error(`T10 map voxel count (${activeT10Data.length}) does not match DCE volume (${N}).`);
  }
  if (activeT10Data) {
    const posSamples = [];
    const stride = Math.max(1, Math.floor(N / 4096));
    for (let i = 0; i < N; i += stride) {
      if (labels && labels[i] === 0) continue;
      const v = activeT10Data[i];
      if (Number.isFinite(v) && v > 0) posSamples.push(v);
    }
    if (posSamples.length > 0) {
      posSamples.sort((a, b) => a - b);
      const med = posSamples[posSamples.length >> 1];
      if (med < 20) {
        throw new Error(
          `Native T10 map values look like seconds rather than milliseconds (median = ${med.toPrecision(4)}). Provide native T10 in milliseconds.`,
        );
      }
    }
  }

  const signalCfg = validateSignalParams({
    signalMode,
    skipFrames,
    baselineFrames,
    baselineFloor,
    trMs,
    flipAngleDeg,
    t10Ms,
    relaxivity,
    frames: T,
    timing,
    bolusArrivalS,
  });

  const startFrame = signalMode === 'concentration' ? 0 : skipFrames;

  // Build AIF only when compartmental model needs one (iAUC is model-free and ignores AIF/cp_mM)
  let aif = null;
  if (model !== 'iAUC') {
    if (aifSource === 'csv') {
      aif = buildCsvAif(timing.timeMin, timing.cpMm);
      if (aif.warnings?.length) warnings.push(...aif.warnings);
    } else {
      aif = buildParkerAif(timing.timeMin, { bolusArrivalS, hct, doseScale });
    }
  }

  let toftsBasis = null;
  let patlakCtx = null;
  let iaucCtx = null;
  if (model === 'ExtendedTofts' || model === 'Tofts') {
    toftsBasis = buildToftsBasis(aif, timing.timeMin, {
      startFrame,
      kepMin,
      kepMax,
      basisCount,
      requireCpEnergy: model === 'ExtendedTofts',
    });
  } else if (model === 'Patlak') {
    patlakCtx = buildPatlakContext(aif, timing.timeMin, { startFrame, patlakStartS, patlakEndS });
  } else {
    iaucCtx = buildIaucContext(timing.timeMin, { bolusArrivalS, iaucWindowS });
  }

  // Discover label IDs (or synthesize single label 1 = foreground tissue when mask is omitted)
  let labelIds = [1];
  const labelIndexById = new Map();
  if (labels) {
    const idSet = new Set();
    for (let i = 0; i < N; i++) {
      if (labels[i] !== 0) idSet.add(labels[i]);
    }
    labelIds = [...idSet].sort((a, b) => a - b);
    if (!labelIds.length) {
      throw new Error('Mask contains no non-zero voxels.');
    }
    if (labelIds.length > MAX_LABELS) {
      throw new Error(`Mask has ${labelIds.length} regions, exceeding the limit of ${MAX_LABELS}.`);
    }
  }
  labelIds.forEach((id, idx) => labelIndexById.set(id, idx));
  const R = labelIds.length;

  // Allocate model-specific output maps
  const validMap = new Uint8Array(N);
  const fitR2Map = model !== 'iAUC' ? new Float32Array(N) : null;
  const ktransMap = model === 'ExtendedTofts' || model === 'Tofts' || model === 'Patlak' ? new Float32Array(N) : null;
  const veMap = model === 'ExtendedTofts' || model === 'Tofts' ? new Float32Array(N) : null;
  const vpMap = model === 'ExtendedTofts' || model === 'Patlak' ? new Float32Array(N) : null;
  const kepMap = model === 'ExtendedTofts' || model === 'Tofts' ? new Float32Array(N) : null;
  const iaucMap = model === 'iAUC' ? new Float32Array(N) : null;
  const peakMap = model === 'iAUC' ? new Float32Array(N) : null;
  const ttpMap = model === 'iAUC' ? new Float32Array(N) : null;

  // Accumulators for regional mean curves and regional valid voxel statistics
  const roiTotalVoxels = new Int32Array(R);
  const roiConvertedVoxels = new Int32Array(R);
  const roiValidVoxels = new Int32Array(R);
  const roiConcSums = Array.from({ length: R }, () => new Float64Array(T));
  const roiStats = Array.from({ length: R }, () => ({
    ktrans: [],
    ve: [],
    vp: [],
    kep: [],
    iauc: [],
    peak: [],
    ttp: [],
    r2: [],
  }));

  const voxelSignal = new Float64Array(T);
  const voxelConc = new Float64Array(T);
  const voxelScratch = new Float64Array(T);

  let inMaskVoxels = 0;
  let validVoxels = 0;
  let boundaryHitVoxels = 0;
  const exclusionCounts = {
    low_signal: 0,
    saturated: 0,
    invalid_t10: 0,
    infeasible: 0,
    low_r2: 0,
    degenerate: 0,
  };

  for (let v = 0; v < N; v++) {
    let rIdx = 0;
    if (labels) {
      const lid = labels[v];
      if (lid === 0) continue;
      rIdx = labelIndexById.get(lid);
    }
    inMaskVoxels++;
    roiTotalVoxels[rIdx]++;

    for (let t = 0; t < T; t++) voxelSignal[t] = dceData[t * N + v];
    const voxelT10 = activeT10Data ? activeT10Data[v] : null;
    const conv = convertVoxelSignal(voxelSignal, voxelConc, signalCfg, voxelT10);
    if (!conv.ok) {
      exclusionCounts[conv.reason ?? 'degenerate']++;
      continue;
    }

    // In direct concentration mode without a mask, skip completely flat zero background voxels
    if (signalMode === 'concentration' && !labels) {
      let maxAbs = 0.0;
      for (let t = 0; t < T; t++) {
        const a = Math.abs(voxelConc[t]);
        if (a > maxAbs) maxAbs = a;
      }
      if (!(maxAbs > 1e-12)) {
        exclusionCounts.low_signal++;
        continue;
      }
    }

    roiConvertedVoxels[rIdx]++;
    const cSum = roiConcSums[rIdx];
    for (let t = 0; t < T; t++) cSum[t] += voxelConc[t];

    if (model === 'ExtendedTofts') {
      const fit = fitExtendedToftsOne(voxelConc, toftsBasis, { minR2, enforceVeBound, yScratch: voxelScratch });
      if (fit.valid && Number.isFinite(Math.fround(fit.ktrans)) && Number.isFinite(Math.fround(fit.vp)) && Number.isFinite(Math.fround(fit.r2))) {
        ktransMap[v] = fit.ktrans;
        vpMap[v] = fit.vp;
        veMap[v] = fit.ve ?? 0.0;
        kepMap[v] = fit.kep ?? 0.0;
        fitR2Map[v] = fit.r2;
        validMap[v] = 1;
        validVoxels++;
        roiValidVoxels[rIdx]++;
        if (fit.boundaryHit) boundaryHitVoxels++;
        roiStats[rIdx].ktrans.push(fit.ktrans);
        roiStats[rIdx].vp.push(fit.vp);
        if (fit.ve !== null) roiStats[rIdx].ve.push(fit.ve);
        if (fit.kep !== null) roiStats[rIdx].kep.push(fit.kep);
        roiStats[rIdx].r2.push(fit.r2);
      } else {
        exclusionCounts[fit.reason ?? 'degenerate']++;
      }
    } else if (model === 'Tofts') {
      const fit = fitToftsOne(voxelConc, toftsBasis, { minR2, enforceVeBound });
      if (fit.valid && Number.isFinite(Math.fround(fit.ktrans)) && Number.isFinite(Math.fround(fit.ve)) && Number.isFinite(Math.fround(fit.r2))) {
        ktransMap[v] = fit.ktrans;
        veMap[v] = fit.ve;
        kepMap[v] = fit.kep;
        fitR2Map[v] = fit.r2;
        validMap[v] = 1;
        validVoxels++;
        roiValidVoxels[rIdx]++;
        if (fit.boundaryHit) boundaryHitVoxels++;
        roiStats[rIdx].ktrans.push(fit.ktrans);
        roiStats[rIdx].ve.push(fit.ve);
        roiStats[rIdx].kep.push(fit.kep);
        roiStats[rIdx].r2.push(fit.r2);
      } else {
        exclusionCounts[fit.reason ?? 'degenerate']++;
      }
    } else if (model === 'Patlak') {
      const fit = fitPatlakOne(voxelConc, patlakCtx, { minR2 });
      if (fit.valid && Number.isFinite(Math.fround(fit.ktrans)) && Number.isFinite(Math.fround(fit.vp)) && Number.isFinite(Math.fround(fit.r2))) {
        ktransMap[v] = fit.ktrans;
        vpMap[v] = fit.vp;
        fitR2Map[v] = fit.r2;
        validMap[v] = 1;
        validVoxels++;
        roiValidVoxels[rIdx]++;
        roiStats[rIdx].ktrans.push(fit.ktrans);
        roiStats[rIdx].vp.push(fit.vp);
        roiStats[rIdx].r2.push(fit.r2);
      } else {
        exclusionCounts[fit.reason ?? 'degenerate']++;
      }
    } else {
      const fit = fitIaucOne(voxelConc, iaucCtx);
      if (fit.valid && Number.isFinite(Math.fround(fit.iauc)) && Number.isFinite(Math.fround(fit.peakConc))) {
        iaucMap[v] = fit.iauc;
        peakMap[v] = fit.peakConc;
        ttpMap[v] = fit.ttpS;
        validMap[v] = 1;
        validVoxels++;
        roiValidVoxels[rIdx]++;
        roiStats[rIdx].iauc.push(fit.iauc);
        roiStats[rIdx].peak.push(fit.peakConc);
        roiStats[rIdx].ttp.push(fit.ttpS);
      } else {
        exclusionCounts[fit.reason ?? 'degenerate']++;
      }
    }
  }

  // Regional curve fits (with continuous golden-section refinement for Tofts / Extended Tofts)
  const roiResults = [];
  const curveRows = [];
  const roiCurves = [];

  for (let r = 0; r < R; r++) {
    const label = labels ? labelIds[r] : 1;
    const convCount = roiConvertedVoxels[r];
    const meanCurve = new Float64Array(T);
    if (convCount > 0) {
      for (let t = 0; t < T; t++) meanCurve[t] = roiConcSums[r][t] / convCount;
    }
    roiCurves.push({ label, curve: meanCurve });

    let roiFit = null;
    if (convCount > 0) {
      if (model === 'ExtendedTofts') {
        roiFit = fitExtendedToftsOne(meanCurve, toftsBasis, { minR2: 0, enforceVeBound, refineContinuous: true, computeFitted: true });
      } else if (model === 'Tofts') {
        roiFit = fitToftsOne(meanCurve, toftsBasis, { minR2: 0, enforceVeBound, refineContinuous: true, computeFitted: true });
      } else if (model === 'Patlak') {
        roiFit = fitPatlakOne(meanCurve, patlakCtx, { minR2: 0, computeFitted: true });
      } else {
        roiFit = fitIaucOne(meanCurve, iaucCtx);
      }
    }

    for (let t = 0; t < T; t++) {
      curveRows.push({
        label,
        frame: t + 1,
        timeS: timing.relTimeS[t],
        aif: aif ? aif.cpAtFrames[t] : null,
        measured: meanCurve[t],
        fitted: roiFit?.fitted ? roiFit.fitted[t] : null,
      });
    }

    const st = roiStats[r];
    const ktS = meanSd(st.ktrans);
    const veS = meanSd(st.ve);
    const vpS = meanSd(st.vp);
    const kepS = meanSd(st.kep);
    const iaucS = meanSd(st.iauc);
    const peakS = meanSd(st.peak);
    const ttpS = meanSd(st.ttp);
    const r2S = meanSd(st.r2);

    roiResults.push({
      label,
      voxels: roiTotalVoxels[r],
      validVoxels: roiValidVoxels[r],
      mm3: roiValidVoxels[r] * voxelVolumeMm3,
      roiCurveFit: roiFit
        ? {
            ktrans: roiFit.ktrans ?? null,
            ve: roiFit.ve ?? null,
            vp: roiFit.vp ?? null,
            kep: roiFit.kep ?? null,
            iauc: roiFit.iauc ?? null,
            peakConc: roiFit.peakConc ?? null,
            ttpS: roiFit.ttpS ?? null,
            r2: roiFit.r2 ?? null,
            valid: roiFit.valid,
          }
        : null,
      ktransMean: ktS.mean,
      ktransSd: ktS.sd,
      veMean: veS.mean,
      vpMean: vpS.mean,
      kepMean: kepS.mean,
      iaucMean: iaucS.mean,
      iaucSd: iaucS.sd,
      peakMean: peakS.mean,
      ttpMeanS: ttpS.mean,
      r2Mean: r2S.mean,
    });
  }

  return {
    model,
    signalMode,
    aifSource: model === 'iAUC' ? null : aifSource,
    usedMask: Boolean(labels),
    usedT10Map: Boolean(activeT10Data),
    timing,
    aif,
    roiResults,
    roiCurves,
    curveRows,
    maps: {
      ktrans: ktransMap,
      ve: veMap,
      vp: vpMap,
      kep: kepMap,
      iauc: iaucMap,
      peak_conc: peakMap,
      ttp_s: ttpMap,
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
