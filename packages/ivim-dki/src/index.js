// High-level pure-JS IVIM & DKI diffusion MRI analysis engine.
import {
  DKI_ESTIMATORS,
  KURTOSIS_CLIP_MAX,
  KURTOSIS_CLIP_MIN,
  buildDkiDesignMatrix,
  computeDkiInvariants,
  computeMkWeights,
  fitDkiVoxel,
  prepareDkiAcquisition,
} from './dki.js';
import { clusterDkiShells, groupExactIvimBvals, parseBvals, parseBvecs } from './gradients.js';
import {
  IVIM_DELTA_MIN,
  IVIM_D_MAX,
  IVIM_D_MIN,
  IVIM_ESTIMATORS,
  IVIM_F_IDENTIFIABLE,
  fitIvimVoxel,
  prepareIvimAcquisition,
} from './ivim.js';
import { buildBaselineMask, checkGridAlignment } from './mask.js';

export const MODES = Object.freeze(['dki', 'ivim']);

export {
  DKI_ESTIMATORS,
  IVIM_DELTA_MIN,
  IVIM_D_MAX,
  IVIM_D_MIN,
  IVIM_ESTIMATORS,
  IVIM_F_IDENTIFIABLE,
  KURTOSIS_CLIP_MAX,
  KURTOSIS_CLIP_MIN,
  buildBaselineMask,
  buildDkiDesignMatrix,
  checkGridAlignment,
  clusterDkiShells,
  computeDkiInvariants,
  computeMkWeights,
  fitDkiVoxel,
  fitIvimVoxel,
  groupExactIvimBvals,
  parseBvals,
  parseBvecs,
  prepareDkiAcquisition,
  prepareIvimAcquisition,
};

function summarize(values) {
  const n = values.length;
  if (!n) return { count: 0, mean: null, sd: null, median: null, q25: null, q75: null, iqr: null };
  const s = Float64Array.from(values);
  s.sort();
  const q = (p) => {
    const pos = p * (n - 1);
    const lo = Math.floor(pos);
    const hi = Math.min(n - 1, lo + 1);
    const frac = pos - lo;
    return s[lo] * (1 - frac) + s[hi] * frac;
  };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += s[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = s[i] - mean;
    sq += d * d;
  }
  const q25 = q(0.25);
  const q75 = q(0.75);
  return {
    count: n,
    mean,
    sd: n > 1 ? Math.sqrt(sq / (n - 1)) : 0,
    median: q(0.5),
    q25,
    q75,
    iqr: q75 - q25,
  };
}

function buildHistogram(values, lo, hi, bins = 16, unit = '') {
  if (!values.length || !(hi > lo)) return null;
  const counts = new Float64Array(bins);
  const step = (hi - lo) / bins;
  let kept = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    let b = Math.floor((v - lo) / step);
    if (b < 0) b = 0;
    else if (b >= bins) b = bins - 1;
    counts[b]++;
    kept++;
  }
  if (!kept) return null;
  const labels = [];
  const pct = [];
  const suffix = unit ? ` ${unit}` : '';
  for (let b = 0; b < bins; b++) {
    const a = lo + b * step;
    const c = lo + (b + 1) * step;
    labels.push(`${a.toFixed(2)}–${c.toFixed(2)}${suffix}`);
    pct.push(Number(((100 * counts[b]) / kept).toFixed(2)));
  }
  return { labels, pct };
}

function medianOf(arr) {
  if (!arr.length) return null;
  const s = Float64Array.from(arr);
  s.sort();
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : 0.5 * (s[mid - 1] + s[mid]);
}

/**
 * Run voxelwise DKI or IVIM analysis on a 4D DWI NIfTI series.
 * `data` is stored in NIfTI frame-major layout: `data[frame * nVoxels + voxel]`.
 */
export function analyzeIvimDki({
  mode = 'dki',
  data,
  dims,
  frames,
  voxelVolumeMm3,
  bvals,
  bvecs = null,
  labels = null,
  dkiEstimator = 'wls',
  ivimEstimator = 'segmented-nlls',
  bSplit = 200,
  maxBValue = 0,
  maskThresholdPct = 5,
  minR2 = 0,
  maxPerfusionFraction = 0.8,
  maxDStar = 300,
}) {
  if (!MODES.includes(mode)) {
    throw new Error(`Unsupported mode "${mode}". Choose: ${MODES.join(', ')}.`);
  }
  const [nx, ny, nz] = dims;
  const nVoxels = nx * ny * nz;
  if (!(nVoxels > 0) || !(frames > 0) || data.length !== nVoxels * frames) {
    throw new Error(`DWI sample count (${data.length}) does not match dims (${dims.join('×')}) × frames (${frames}).`);
  }
  if (bvals.length !== frames) {
    throw new Error(`bval count (${bvals.length}) does not match 4D DWI frames (${frames}).`);
  }
  if (labels && labels.length !== nVoxels) {
    throw new Error(`ROI mask voxel count (${labels.length}) does not match 3D spatial grid (${nVoxels}).`);
  }

  const voxelVolMl = voxelVolumeMm3 / 1000;

  // Identify unique positive ROI labels if supplied
  let uniqueLabels = [];
  if (labels) {
    const set = new Set();
    for (let v = 0; v < nVoxels; v++) {
      if (labels[v] > 0) set.add(labels[v]);
    }
    uniqueLabels = Array.from(set).sort((a, b) => a - b);
    if (!uniqueLabels.length) {
      throw new Error('Supplied ROI mask contains no non-zero labels.');
    }
  }

  if (mode === 'dki') {
    if (!DKI_ESTIMATORS.includes(dkiEstimator)) {
      throw new Error(`Unsupported dkiEstimator "${dkiEstimator}". Choose: ${DKI_ESTIMATORS.join(', ')}.`);
    }
    if (!bvecs) {
      throw new Error('DKI mode requires a .bvec gradient direction file alongside .bval.');
    }
    const acq = prepareDkiAcquisition(bvals, bvecs, maxBValue);
    const maskRes = labels
      ? { mask: Uint8Array.from(labels, (v) => (v > 0 ? 1 : 0)), threshold: null, p99: null }
      : buildBaselineMask(data, nVoxels, acq.baselineIndices, maskThresholdPct);

    const s0Map = new Float32Array(nVoxels);
    const mdMap = new Float32Array(nVoxels);
    const adMap = new Float32Array(nVoxels);
    const rdMap = new Float32Array(nVoxels);
    const faMap = new Float32Array(nVoxels);
    const mkMap = new Float32Array(nVoxels);
    const akMap = new Float32Array(nVoxels);
    const rkMap = new Float32Array(nVoxels);
    const mktMap = new Float32Array(nVoxels);
    const r2Map = new Float32Array(nVoxels);
    const validMask = new Uint8Array(nVoxels);
    const dirValidMask = new Uint8Array(nVoxels);
    const fittedMask = new Uint8Array(nVoxels);
    const sigBuf = new Float64Array(frames);

    let eligibleVoxels = 0;
    let fittedVoxels = 0;
    let validVoxels = 0;
    let droppedSignalVoxels = 0;
    let directionalDegenerateVoxels = 0;
    const clippedVoxels = { mk: 0, ak: 0, rk: 0, mkt: 0 };
    const rejectCounts = {};

    for (let v = 0; v < nVoxels; v++) {
      if (!maskRes.mask[v]) continue;
      eligibleVoxels++;
      for (let f = 0; f < frames; f++) sigBuf[f] = data[f * nVoxels + v];
      const fit = fitDkiVoxel(sigBuf, bvals, bvecs, acq.activeIndices, acq.fullX, acq.fullQr, dkiEstimator);
      if (!fit.ok) {
        rejectCounts[fit.reason] = (rejectCounts[fit.reason] || 0) + 1;
        continue;
      }
      fittedVoxels++;
      fittedMask[v] = 1;
      if (fit.droppedRows > 0) droppedSignalVoxels++;
      if (fit.directionalDegenerate) directionalDegenerateVoxels++;

      if (minR2 <= 0 || fit.r2 >= minR2) {
        validVoxels++;
        validMask[v] = 1;
        s0Map[v] = fit.s0;
        mdMap[v] = fit.md;
        adMap[v] = fit.ad;
        rdMap[v] = fit.rd;
        faMap[v] = fit.fa;
        mkMap[v] = fit.mk;
        mktMap[v] = fit.mkt;
        r2Map[v] = fit.r2;
        if (fit.mkClipped) clippedVoxels.mk++;
        if (fit.mktClipped) clippedVoxels.mkt++;
        if (!fit.directionalDegenerate) {
          dirValidMask[v] = 1;
          akMap[v] = fit.ak;
          rkMap[v] = fit.rk;
          if (fit.akClipped) clippedVoxels.ak++;
          if (fit.rkClipped) clippedVoxels.rk++;
        }
      } else {
        rejectCounts.below_min_r2 = (rejectCounts.below_min_r2 || 0) + 1;
      }
    }

    if (validVoxels === 0) {
      throw new Error(
        `No voxels passed DKI fitting and quality criteria (${eligibleVoxels} masked, ${fittedVoxels} fitted, minR2=${minR2}).`,
      );
    }

    const summarizeRegion = (predicate) => {
      let elig = 0;
      let fitN = 0;
      const mds = [];
      const ads = [];
      const rds = [];
      const fas = [];
      const mks = [];
      const aks = [];
      const rks = [];
      const mkts = [];
      const r2s = [];
      for (let v = 0; v < nVoxels; v++) {
        if (!predicate(v)) continue;
        elig++;
        if (fittedMask[v]) fitN++;
        if (!validMask[v]) continue;
        mds.push(mdMap[v]);
        ads.push(adMap[v]);
        rds.push(rdMap[v]);
        fas.push(faMap[v]);
        mks.push(mkMap[v]);
        if (dirValidMask[v]) {
          aks.push(akMap[v]);
          rks.push(rkMap[v]);
        }
        mkts.push(mktMap[v]);
        r2s.push(r2Map[v]);
      }
      return {
        eligibleVoxels: elig,
        fittedVoxels: fitN,
        validVoxels: mds.length,
        validVolumeMl: mds.length * voxelVolMl,
        md: summarize(mds),
        ad: summarize(ads),
        rd: summarize(rds),
        fa: summarize(fas),
        mk: summarize(mks),
        ak: summarize(aks),
        rk: summarize(rks),
        mkt: summarize(mkts),
        r2: summarize(r2s),
      };
    };

    const wholeSummary = summarizeRegion((v) => Boolean(maskRes.mask[v]));
    const roiSummaries = uniqueLabels.map((lbl) => ({
      label: lbl,
      ...summarizeRegion((v) => labels[v] === lbl),
    }));

    // Shell-averaged normalized decay curve across valid voxels (observed vs fitted isotropic DKI approximation)
    const curvePoints = [];
    const shellGroups = [{ meanB: 0, indices: acq.baselineIndices }, ...acq.shells];
    const validIdxList = [];
    for (let v = 0; v < nVoxels; v++) if (validMask[v]) validIdxList.push(v);
    const stride = Math.max(1, Math.floor(validIdxList.length / 2000));
    const sampledValid = [];
    for (let i = 0; i < validIdxList.length; i += stride) sampledValid.push(validIdxList[i]);

    const medMd = wholeSummary.md.median ?? 0;
    const medMk = wholeSummary.mk.median ?? 0;
    for (const sh of shellGroups) {
      const obsNorm = [];
      for (const v of sampledValid) {
        const s0v = s0Map[v];
        if (!(s0v > 0)) continue;
        let sum = 0;
        for (const fIdx of sh.indices) sum += data[fIdx * nVoxels + v];
        obsNorm.push(sum / (sh.indices.length * s0v));
      }
      const bt = sh.meanB / 1000;
      const predNorm = Math.exp(-bt * medMd + (bt * bt * medMd * medMd * medMk) / 6);
      curvePoints.push({
        bValue: Number(sh.meanB.toFixed(1)),
        count: sh.indices.length,
        observedNorm: medianOf(obsNorm),
        predictedNorm: predNorm,
      });
    }

    const mkVals = [];
    for (let v = 0; v < nVoxels; v++) if (validMask[v]) mkVals.push(mkMap[v]);

    return {
      mode: 'dki',
      estimator: dkiEstimator,
      acquisition: {
        activeVolumes: acq.activeIndices.length,
        baselineCount: acq.baselineCount,
        shellMeans: acq.shells.map((s) => Number(s.meanB.toFixed(1))),
        shellCounts: acq.shells.map((s) => s.indices.length),
        maxB: acq.maxB,
        designCondRatio: acq.condRatio,
      },
      wholeSummary,
      roiSummaries,
      curves: curvePoints,
      histogram: buildHistogram(mkVals, 0, 2.5, 16, ''),
      maps: {
        s0: s0Map,
        md: mdMap,
        ad: adMap,
        rd: rdMap,
        fa: faMap,
        mk: mkMap,
        ak: akMap,
        rk: rkMap,
        mkt: mktMap,
        r2: r2Map,
        validMask,
      },
      diagnostics: {
        eligibleVoxels,
        fittedVoxels,
        validVoxels,
        droppedSignalVoxels,
        directionalDegenerateVoxels,
        clippedVoxels,
        rejectCounts,
        warnings: acq.warnings,
      },
    };
  }

  // IVIM mode
  if (!IVIM_ESTIMATORS.includes(ivimEstimator)) {
    throw new Error(`Unsupported ivimEstimator "${ivimEstimator}". Choose: ${IVIM_ESTIMATORS.join(', ')}.`);
  }
  const acq = prepareIvimAcquisition(bvals, { bSplit, maxBValue });
  const baselineVolIndices = acq.baselineGroupIndices.flatMap((k) => acq.groups[k].indices);
  const maskRes = labels
    ? { mask: Uint8Array.from(labels, (v) => (v > 0 ? 1 : 0)), threshold: null, p99: null }
    : buildBaselineMask(data, nVoxels, baselineVolIndices, maskThresholdPct);

  const s0Map = new Float32Array(nVoxels);
  const fMap = new Float32Array(nVoxels);
  const dMap = new Float32Array(nVoxels);
  const dStarMap = new Float32Array(nVoxels);
  const dStarRawMap = new Float32Array(nVoxels);
  const fDStarMap = new Float32Array(nVoxels);
  const r2Map = new Float32Array(nVoxels);
  const validMask = new Uint8Array(nVoxels);
  const fittedMask = new Uint8Array(nVoxels);
  const identDStarMask = new Uint8Array(nVoxels);
  const sigBuf = new Float64Array(frames);

  let eligibleVoxels = 0;
  let fittedVoxels = 0;
  let validVoxels = 0;
  let dStarIdentifiableVoxels = 0;
  let dStarAtBoundVoxels = 0;
  let fZeroVoxels = 0;
  const rejectCounts = {};

  for (let v = 0; v < nVoxels; v++) {
    if (!maskRes.mask[v]) continue;
    eligibleVoxels++;
    for (let f = 0; f < frames; f++) sigBuf[f] = data[f * nVoxels + v];
    const fit = fitIvimVoxel(sigBuf, acq, {
      estimator: ivimEstimator,
      maxPerfusionFraction,
      maxDStar,
    });
    if (!fit.ok) {
      rejectCounts[fit.reason || 'fit_failed'] = (rejectCounts[fit.reason || 'fit_failed'] || 0) + 1;
      continue;
    }
    fittedVoxels++;
    fittedMask[v] = 1;
    if (fit.f < 0.01) fZeroVoxels++;
    if (fit.dStarAtBound) dStarAtBoundVoxels++;

    if (minR2 <= 0 || fit.r2 >= minR2) {
      validVoxels++;
      validMask[v] = 1;
      s0Map[v] = fit.s0;
      fMap[v] = fit.fPct;
      dMap[v] = fit.D;
      dStarMap[v] = fit.dStar;
      dStarRawMap[v] = fit.dStarRaw;
      fDStarMap[v] = fit.fDStar;
      r2Map[v] = fit.r2;
      if (fit.dStarIdentifiable) {
        identDStarMask[v] = 1;
        dStarIdentifiableVoxels++;
      }
    } else {
      rejectCounts.below_min_r2 = (rejectCounts.below_min_r2 || 0) + 1;
    }
  }

  if (validVoxels === 0) {
    throw new Error(
      `No voxels passed IVIM fitting and quality criteria (${eligibleVoxels} masked, ${fittedVoxels} fitted, minR2=${minR2}).`,
    );
  }

  const summarizeRegion = (predicate) => {
    let elig = 0;
    let fitN = 0;
    const fs = [];
    const ds = [];
    const dStars = [];
    const fDStars = [];
    const r2s = [];
    for (let v = 0; v < nVoxels; v++) {
      if (!predicate(v)) continue;
      elig++;
      if (fittedMask[v]) fitN++;
      if (!validMask[v]) continue;
      fs.push(fMap[v]);
      ds.push(dMap[v]);
      r2s.push(r2Map[v]);
      if (identDStarMask[v]) {
        dStars.push(dStarMap[v]);
        fDStars.push(fDStarMap[v]);
      }
    }
    return {
      eligibleVoxels: elig,
      fittedVoxels: fitN,
      validVoxels: fs.length,
      dStarIdentifiableVoxels: dStars.length,
      validVolumeMl: fs.length * voxelVolMl,
      fPct: summarize(fs),
      D: summarize(ds),
      dStar: summarize(dStars),
      fDStar: summarize(fDStars),
      r2: summarize(r2s),
    };
  };

  const wholeSummary = summarizeRegion((v) => Boolean(maskRes.mask[v]));
  const roiSummaries = uniqueLabels.map((lbl) => ({
    label: lbl,
    ...summarizeRegion((v) => labels[v] === lbl),
  }));

  // Median normalized signal decay curve across exact IVIM b-values (median of actual voxel fits)
  const validIdxList = [];
  for (let v = 0; v < nVoxels; v++) if (validMask[v]) validIdxList.push(v);
  const stride = Math.max(1, Math.floor(validIdxList.length / 2000));
  const sampledValid = [];
  for (let i = 0; i < validIdxList.length; i += stride) sampledValid.push(validIdxList[i]);

  const curvePoints = acq.groups.map((grp) => {
    const obsNorm = [];
    const predNorm = [];
    for (const v of sampledValid) {
      const s0v = s0Map[v];
      if (!(s0v > 0)) continue;
      let sum = 0;
      for (const fIdx of grp.indices) sum += data[fIdx * nVoxels + v];
      obsNorm.push(sum / (grp.indices.length * s0v));
      const fv = fMap[v] / 100;
      predNorm.push(fv * Math.exp(-grp.bt * dStarRawMap[v]) + (1 - fv) * Math.exp(-grp.bt * dMap[v]));
    }
    return {
      bValue: Number(grp.b.toFixed(1)),
      count: grp.count,
      observedNorm: medianOf(obsNorm),
      predictedNorm: medianOf(predNorm),
    };
  });

  const fVals = [];
  for (let v = 0; v < nVoxels; v++) if (validMask[v]) fVals.push(fMap[v]);

  return {
    mode: 'ivim',
    estimator: ivimEstimator,
    acquisition: {
      activeVolumes: acq.activeIndices.length,
      uniqueBValues: acq.groups.map((g) => Number(g.b.toFixed(1))),
      groupCounts: acq.groups.map((g) => g.count),
      bSplit,
      maxB: acq.maxB,
    },
    wholeSummary,
    roiSummaries,
    curves: curvePoints,
    histogram: buildHistogram(fVals, 0, Math.min(100, maxPerfusionFraction * 100), 16, '%'),
    maps: {
      s0: s0Map,
      ivimF: fMap,
      ivimD: dMap,
      ivimDStar: dStarMap,
      ivimFDStar: fDStarMap,
      r2: r2Map,
      validMask,
    },
    diagnostics: {
      eligibleVoxels,
      fittedVoxels,
      validVoxels,
      dStarIdentifiableVoxels,
      dStarAtBoundVoxels,
      fZeroVoxels,
      rejectCounts,
      warnings: acq.warnings,
    },
  };
}
