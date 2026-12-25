import {
  buildVarProGrid,
  computeSignalSpaceR2,
  fitTruncationCurve,
  fitVarProCurve,
  fitWlsLogLinCurve,
  validateEchoTimes,
} from "./models.js";
import { computeLicMgPerG, LIC_CALIBRATIONS, licMgToUmol } from "./lic.js";

const FIRST_ECHO_DOMINATED_PRODUCT = Math.log(50); // ~3.912023 -> S(TE1)/S0 < 2% (S0 > 50*S(TE1))
const SATURATION_REL_MARGIN = 1e-4; // 0.01% below r2MaxS1 counts as upper-bound saturated

function quantileSorted(sorted, q) {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0];
  const pos = q * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (pos - lo) * (sorted[hi] - sorted[lo]);
}

function summarizeValues(values) {
  if (!values.length) {
    return { count: 0, median: NaN, iqr: NaN, p25: NaN, p75: NaN, mean: NaN, sd: NaN };
  }
  const sorted = Float64Array.from(values);
  sorted.sort();
  const p25 = quantileSorted(sorted, 0.25);
  const median = quantileSorted(sorted, 0.5);
  const p75 = quantileSorted(sorted, 0.75);
  let sum = 0;
  for (let i = 0; i < sorted.length; i += 1) sum += sorted[i];
  const mean = sum / sorted.length;
  let ss = 0;
  for (let i = 0; i < sorted.length; i += 1) {
    const d = sorted[i] - mean;
    ss += d * d;
  }
  const sd = sorted.length > 1 ? Math.sqrt(ss / (sorted.length - 1)) : 0;
  return { count: sorted.length, median, iqr: p75 - p25, p25, p75, mean, sd };
}

function buildHistogram(values, numBins = 24) {
  if (!values.length) {
    return { labels: [], counts: [] };
  }
  const sorted = Float64Array.from(values);
  sorted.sort();
  const lo = sorted[0];
  const hi = quantileSorted(sorted, 0.99);
  const maxEdge = hi > lo ? hi : sorted[sorted.length - 1];
  if (!(maxEdge > lo)) {
    return { labels: [lo.toFixed(1)], counts: [sorted.length] };
  }
  const width = (maxEdge - lo) / numBins;
  const counts = new Array(numBins).fill(0);
  for (let i = 0; i < sorted.length; i += 1) {
    const v = sorted[i];
    if (v > maxEdge) continue;
    const b = Math.min(numBins - 1, Math.max(0, Math.floor((v - lo) / width)));
    counts[b] += 1;
  }
  const labels = [];
  for (let b = 0; b < numBins; b += 1) {
    labels.push((lo + (b + 0.5) * width).toFixed(1));
  }
  return { labels, counts };
}

function medianEchoSpacingMs(tesMs) {
  const diffs = [];
  for (let i = 1; i < tesMs.length; i += 1) diffs.push(tesMs[i] - tesMs[i - 1]);
  diffs.sort((a, b) => a - b);
  return quantileSorted(diffs, 0.5);
}

/**
 * Analyze a 4D multi-echo GRE magnitude volume (X*Y*Z*E in NIfTI frame-major layout).
 */
export function analyzeR2Star({
  data,
  dims,
  frames,
  voxelVolumeMm3,
  echoTimesMs,
  model = "mono_exp",
  licCalibration = "none",
  labels = null,
  maskThresholdPct = 8,
  r2MaxS1 = 2000,
  minR2 = 0,
  truncationR2Target = 0.995,
  minEchoes = 3,
  onProgress = null,
}) {
  if (!Array.isArray(dims) || dims.length !== 3 || dims.some((d) => !Number.isInteger(d) || d < 1)) {
    throw new Error("Volume dimensions must be 3 positive integers [nx, ny, nz].");
  }
  const volSize = dims[0] * dims[1] * dims[2];
  if (!Number.isInteger(frames) || frames < 3) {
    throw new Error(`Multi-echo R2* mapping requires a 4D volume with at least 3 echoes (got ${frames}).`);
  }
  if (!data || data.length !== volSize * frames) {
    throw new Error(`Input array length (${data?.length}) does not match dims*frames (${volSize * frames}).`);
  }
  if (!Number.isFinite(voxelVolumeMm3) || voxelVolumeMm3 <= 0) {
    throw new Error(`Invalid voxel volume (${voxelVolumeMm3} mm^3).`);
  }
  if (!Object.prototype.hasOwnProperty.call(LIC_CALIBRATIONS, licCalibration)) {
    throw new Error(`Unknown LIC calibration "${licCalibration}".`);
  }
  if (!Number.isFinite(r2MaxS1) || r2MaxS1 < 100 || r2MaxS1 > 5000) {
    throw new Error(`Max R2* bound (${r2MaxS1} s^-1) must be between 100 and 5000 s^-1.`);
  }
  if (!Number.isFinite(minR2) || minR2 < 0 || minR2 >= 1) {
    throw new Error(`Minimum R^2 filter (${minR2}) must be in [0, 1).`);
  }
  if (!Number.isFinite(maskThresholdPct) || maskThresholdPct < 0 || maskThresholdPct >= 100) {
    throw new Error(`Foreground mask threshold (${maskThresholdPct}%) must be in [0, 100).`);
  }
  if (model === "truncation") {
    if (!Number.isFinite(truncationR2Target) || truncationR2Target < 0.8 || truncationR2Target >= 1) {
      throw new Error(`Truncation target R^2 (${truncationR2Target}) must be in [0.8, 1).`);
    }
    if (!Number.isInteger(minEchoes) || minEchoes < 3 || minEchoes > frames) {
      throw new Error(`Truncation minimum echoes (${minEchoes}) must be an integer between 3 and ${frames}.`);
    }
  }
  if (labels && labels.length !== volSize) {
    throw new Error(`ROI mask length (${labels.length}) does not match 3D volume size (${volSize}).`);
  }

  const tesMs = validateEchoTimes(echoTimesMs, model, frames);
  const tSec = new Float64Array(frames);
  for (let e = 0; e < frames; e += 1) tSec[e] = tesMs[e] / 1000;

  // Build foreground mask (from ROI labels if supplied, else P99 threshold on TE1)
  const inMask = new Uint8Array(volSize);
  let maskThresholdValue = NaN;
  let maskSource = "auto_te1_p99";

  if (labels) {
    maskSource = "roi_mask";
    for (let v = 0; v < volSize; v += 1) {
      if (labels[v] > 0) inMask[v] = 1;
    }
  } else {
    const posTe1 = [];
    for (let v = 0; v < volSize; v += 1) {
      const s0 = data[v];
      if (Number.isFinite(s0) && s0 > 0) posTe1.push(s0);
    }
    if (!posTe1.length) {
      throw new Error("First echo contains no positive finite voxels.");
    }
    posTe1.sort((a, b) => a - b);
    const p99 = quantileSorted(posTe1, 0.99);
    maskThresholdValue = (maskThresholdPct / 100) * p99;
    for (let v = 0; v < volSize; v += 1) {
      const s0 = data[v];
      if (Number.isFinite(s0) && s0 > maskThresholdValue && s0 > 0) {
        inMask[v] = 1;
      }
    }
  }

  const hasNoiseFloor = model === "sqexp" || model === "offset";
  const isTruncation = model === "truncation";
  const hasLic = licCalibration !== "none";
  const calInfo = LIC_CALIBRATIONS[licCalibration];

  // Exportable zero-filled maps + uint8 masks (compatible with analysis-workspace imageResult)
  const r2starMap = new Float32Array(volSize);
  const t2starMap = new Float32Array(volSize);
  const s0Map = new Float32Array(volSize);
  const fitR2Map = new Float32Array(volSize);
  const noiseFloorMap = hasNoiseFloor ? new Float32Array(volSize) : null;
  const echoesUsedMap = isTruncation
    ? (frames <= 255 ? new Uint8Array(volSize) : new Float32Array(volSize))
    : null;
  const licMap = hasLic ? new Float32Array(volSize) : null;
  const validityMask = new Uint8Array(volSize); // 0=excluded/outside, 1=valid, 2=QC-flagged
  const usableMask = new Uint8Array(volSize);   // 1 iff validityMask === 1
  const saturatedMask = new Uint8Array(volSize); // 1 iff voxel reached R2* upper bound

  // Exact float64 arrays for summary statistics & oracle inspection (NaN outside valid)
  const r2starExact = new Float64Array(volSize);
  const t2starExact = new Float64Array(volSize);
  const s0Exact = new Float64Array(volSize);
  const fitR2Exact = new Float64Array(volSize);
  const noiseFloorExact = hasNoiseFloor ? new Float64Array(volSize) : null;
  const licExact = hasLic ? new Float64Array(volSize) : null;
  r2starExact.fill(NaN);
  t2starExact.fill(NaN);
  s0Exact.fill(NaN);
  fitR2Exact.fill(NaN);
  if (noiseFloorExact) noiseFloorExact.fill(NaN);
  if (licExact) licExact.fill(NaN);

  const grid = buildVarProGrid(r2MaxS1);
  const yBuf = new Float64Array(frames);
  const scratch = {
    eBuf: new Float64Array(frames),
    zBuf: new Float64Array(frames),
    gVals: new Float64Array(grid.length),
  };

  const saturationCutoff = r2MaxS1 * (1 - SATURATION_REL_MARGIN);

  let eligibleVoxels = 0;
  let validVoxels = 0;
  let zeroRateVoxels = 0;
  let saturatedVoxels = 0;
  let firstEchoDominatedVoxels = 0;
  let lowR2Voxels = 0;
  let truncatedVoxels = 0;
  let aboveLicLimitVoxels = 0;
  let licValidVoxels = 0;

  const progressStep = Math.max(1024, Math.floor(volSize / 25));

  for (let v = 0; v < volSize; v += 1) {
    if (onProgress && v > 0 && v % progressStep === 0) {
      onProgress(v / volSize);
    }
    if (!inMask[v]) continue;

    // Extract echo curve and validate non-negative finite magnitude intensities
    let badInput = false;
    let maxVal = 0;
    for (let e = 0; e < frames; e += 1) {
      const val = data[e * volSize + v];
      if (!Number.isFinite(val) || val < 0) {
        badInput = true;
        break;
      }
      yBuf[e] = val;
      if (val > maxVal) maxVal = val;
    }
    if (badInput || !(yBuf[0] > 0) || !(maxVal > 0)) {
      validityMask[v] = 0;
      continue;
    }

    eligibleVoxels += 1;

    let r2star;
    let s0;
    let noiseFloor = 0;
    let r2;
    let echoesUsed = frames;

    if (model === "wls_loglin") {
      const fit = fitWlsLogLinCurve(tSec, yBuf, frames, r2MaxS1);
      if (!fit) {
        validityMask[v] = 0;
        eligibleVoxels -= 1;
        continue;
      }
      r2star = fit.r2star;
      s0 = fit.s0;
      r2 = computeSignalSpaceR2(tSec, yBuf, frames, fit, "wls_loglin");
    } else if (model === "truncation") {
      const fit = fitTruncationCurve(
        tSec,
        yBuf,
        frames,
        r2MaxS1,
        grid,
        truncationR2Target,
        minEchoes,
        scratch
      );
      r2star = fit.r2star;
      s0 = fit.s0;
      r2 = fit.r2;
      echoesUsed = fit.echoesUsed;
      if (fit.truncated) truncatedVoxels += 1;
    } else {
      const fit = fitVarProCurve(tSec, yBuf, frames, model, r2MaxS1, grid, scratch);
      r2star = fit.r2star;
      s0 = fit.s0;
      noiseFloor = fit.noiseFloor;
      r2 = computeSignalSpaceR2(tSec, yBuf, frames, fit, model);
    }

    const isSaturated = r2star >= saturationCutoff;
    const isFirstEchoDominated = r2star > 0 && r2star * tSec[0] > FIRST_ECHO_DOMINATED_PRODUCT;
    const isLowR2 = minR2 > 0 && (!Number.isFinite(r2) || r2 < minR2);
    const isFloat32Overflow = !Number.isFinite(Math.fround(s0)) || !Number.isFinite(Math.fround(noiseFloor));

    if (isSaturated) {
      saturatedVoxels += 1;
      saturatedMask[v] = 1;
      if (licMap) licMap[v] = NaN;
    }
    if (isFirstEchoDominated) firstEchoDominatedVoxels += 1;
    if (isLowR2) lowR2Voxels += 1;

    if (
      !Number.isFinite(r2star) ||
      !Number.isFinite(s0) ||
      isFloat32Overflow ||
      isSaturated ||
      isFirstEchoDominated ||
      isLowR2
    ) {
      validityMask[v] = 2;
      continue;
    }

    validityMask[v] = 1;
    usableMask[v] = 1;
    validVoxels += 1;
    if (isTruncation) {
      echoesUsedMap[v] = echoesUsed;
    }

    r2starMap[v] = r2star;
    s0Map[v] = s0;
    fitR2Map[v] = Number.isFinite(r2) ? r2 : 0;
    r2starExact[v] = r2star;
    s0Exact[v] = s0;
    fitR2Exact[v] = r2;

    if (r2star > 1e-6) {
      const t2s = 1000 / r2star;
      t2starMap[v] = t2s;
      t2starExact[v] = t2s;
    } else {
      zeroRateVoxels += 1;
      t2starMap[v] = 0;
      t2starExact[v] = NaN;
    }

    if (hasNoiseFloor) {
      noiseFloorMap[v] = noiseFloor;
      noiseFloorExact[v] = noiseFloor;
    }

    if (hasLic) {
      const licVal = computeLicMgPerG(r2star, licCalibration);
      if (Number.isFinite(licVal)) {
        licMap[v] = licVal;
        licExact[v] = licVal;
        licValidVoxels += 1;
        if (calInfo.upperPracticalMgG !== null && licVal > calInfo.upperPracticalMgG) {
          aboveLicLimitVoxels += 1;
        }
      }
    }
  }

  if (eligibleVoxels === 0) {
    throw new Error("No eligible voxels found inside the analysis mask.");
  }

  const voxelMl = voxelVolumeMm3 / 1000;

  function summarizeRegion(predicate) {
    const r2sVals = [];
    const t2sVals = [];
    const s0Vals = [];
    const r2Vals = [];
    const nfVals = [];
    const licMgVals = [];
    const licUmolVals = [];
    const echoVals = [];
    let regEligible = 0;
    let regValid = 0;
    let regZeroRate = 0;
    let regFlagged = 0;
    let regSaturated = 0;

    for (let v = 0; v < volSize; v += 1) {
      if (!predicate(v)) continue;
      const vm = validityMask[v];
      if (vm === 0) continue;
      regEligible += 1;
      if (saturatedMask[v] === 1) regSaturated += 1;
      if (vm === 2) {
        regFlagged += 1;
        continue;
      }
      regValid += 1;
      r2sVals.push(r2starExact[v]);
      if (Number.isFinite(t2starExact[v])) {
        t2sVals.push(t2starExact[v]);
      } else {
        regZeroRate += 1;
      }
      s0Vals.push(s0Exact[v]);
      if (Number.isFinite(fitR2Exact[v])) r2Vals.push(fitR2Exact[v]);
      if (hasNoiseFloor && Number.isFinite(noiseFloorExact[v])) nfVals.push(noiseFloorExact[v]);
      if (isTruncation) echoVals.push(echoesUsedMap[v]);
      if (hasLic && Number.isFinite(licExact[v])) {
        licMgVals.push(licExact[v]);
        licUmolVals.push(licMgToUmol(licExact[v]));
      }
    }

    const regLicWithheld = hasLic && regEligible > 0 && regSaturated / regEligible > 0.5;
    return {
      eligibleVoxels: regEligible,
      validVoxels: regValid,
      flaggedVoxels: regFlagged,
      saturatedVoxels: regSaturated,
      zeroRateVoxels: regZeroRate,
      t2starFiniteVoxels: t2sVals.length,
      licValidVoxels: regLicWithheld ? 0 : licMgVals.length,
      licWithheld: regLicWithheld,
      validVolumeMl: regValid * voxelMl,
      r2starS1: summarizeValues(r2sVals),
      t2starMs: summarizeValues(t2sVals),
      s0: summarizeValues(s0Vals),
      fitR2: summarizeValues(r2Vals),
      noiseFloor: hasNoiseFloor ? summarizeValues(nfVals) : null,
      echoesUsed: isTruncation ? summarizeValues(echoVals) : null,
      licMgG: hasLic && !regLicWithheld ? summarizeValues(licMgVals) : null,
      licUmolG: hasLic && !regLicWithheld ? summarizeValues(licUmolVals) : null,
      _r2sRaw: r2sVals,
    };
  }

  const wholeRaw = summarizeRegion((v) => inMask[v] === 1);
  const histogram = buildHistogram(wholeRaw._r2sRaw, 24);
  const { _r2sRaw: _drop, ...wholeSummary } = wholeRaw;

  const roiSummaries = [];
  if (labels) {
    const labelSet = new Set();
    for (let v = 0; v < volSize; v += 1) {
      if (labels[v] > 0) labelSet.add(labels[v]);
    }
    const sortedLabels = Array.from(labelSet).sort((a, b) => a - b);
    for (const lbl of sortedLabels) {
      const { _r2sRaw: _dropRoi, ...summary } = summarizeRegion((v) => labels[v] === lbl);
      roiSummaries.push({ label: lbl, ...summary });
    }
  }

  const finalLicMap = hasLic && licValidVoxels > 0 ? licMap : null;
  const finalLicExact = hasLic && licValidVoxels > 0 ? licExact : null;

  // Median observed signal across echoes inside valid voxels (for decay curve plot)
  const medianDecayCurve = new Array(frames).fill(0);
  if (validVoxels > 0) {
    const tmp = new Float64Array(validVoxels);
    for (let e = 0; e < frames; e += 1) {
      let idx = 0;
      const offset = e * volSize;
      for (let v = 0; v < volSize; v += 1) {
        if (validityMask[v] === 1) {
          tmp[idx] = data[offset + v];
          idx += 1;
        }
      }
      tmp.sort();
      medianDecayCurve[e] = quantileSorted(tmp, 0.5);
    }
  }

  // Scientific & acquisition QC warnings
  const warnings = [];
  if (hasLic) {
    warnings.push(
      `Confirm scanner field strength matches ${calInfo.fieldStrengthT} T for ${calInfo.label} (NIfTI headers do not record B0).`
    );
    if (!labels) {
      warnings.push(
        "LIC calibration applies to hepatic parenchyma; supply a liver ROI mask on multi-organ scans."
      );
    }
    if (model === "mono_exp" || model === "wls_loglin") {
      warnings.push(
        `Model "${model}" does not correct for signal-floor bias in severe iron overload; consider "sqexp" or "truncation".`
      );
    }
    const medDte = medianEchoSpacingMs(tesMs);
    if (tesMs[0] > 1.5 || medDte > 1.5) {
      warnings.push(
        `First echo (${tesMs[0].toFixed(2)} ms) or echo spacing (${medDte.toFixed(2)} ms) exceeds 1.5 ms; ESGAR/SAR guidelines recommend <= 1 ms for severe hepatic iron.`
      );
    }
    if (!wholeSummary.licWithheld && aboveLicLimitVoxels > 0 && licValidVoxels > 0) {
      const pct = ((100 * aboveLicLimitVoxels) / licValidVoxels).toFixed(1);
      warnings.push(
        `${aboveLicLimitVoxels} voxels (${pct}%) exceed ESGAR/SAR practical R2*-LIC guidance (>${calInfo.upperPracticalMgG} mg Fe/g dw at ${calInfo.fieldStrengthT} T).`
      );
    }
    if (licValidVoxels === 0) {
      warnings.push(
        `No valid LIC voxels remain (${saturatedVoxels}/${eligibleVoxels} reached the R2* upper bound ${r2MaxS1} s^-1); liver iron map and summary were omitted.`
      );
    } else {
      if (wholeSummary.licWithheld) {
        warnings.push(
          `LIC summary for whole_mask withheld because ${wholeSummary.saturatedVoxels}/${wholeSummary.eligibleVoxels} voxels (${((100 * wholeSummary.saturatedVoxels) / wholeSummary.eligibleVoxels).toFixed(1)}%) reached the R2* upper bound (${r2MaxS1} s^-1).`
        );
      }
      for (const r of roiSummaries) {
        if (r.licWithheld) {
          warnings.push(
            `LIC summary for roi_${r.label} withheld because ${r.saturatedVoxels}/${r.eligibleVoxels} voxels (${((100 * r.saturatedVoxels) / r.eligibleVoxels).toFixed(1)}%) reached the R2* upper bound (${r2MaxS1} s^-1).`
          );
        }
      }
    }
  }
  if (eligibleVoxels > 0 && saturatedVoxels / eligibleVoxels > 0.05) {
    warnings.push(
      `${saturatedVoxels} voxels (${((100 * saturatedVoxels) / eligibleVoxels).toFixed(1)}%) reached the R2* upper bound (${r2MaxS1} s^-1) and were flagged.`
    );
  }
  if (eligibleVoxels > 0 && firstEchoDominatedVoxels / eligibleVoxels > 0.05) {
    warnings.push(
      `${firstEchoDominatedVoxels} voxels (${((100 * firstEchoDominatedVoxels) / eligibleVoxels).toFixed(1)}%) were first-echo-dominated (S(TE1)/S0 < 2%) and flagged as unidentifiable.`
    );
  }
  if (validVoxels > 0 && zeroRateVoxels / validVoxels > 0.05) {
    warnings.push(
      `${zeroRateVoxels} valid voxels (${((100 * zeroRateVoxels) / validVoxels).toFixed(1)}%) showed zero measurable decay (R2* = 0 s^-1); excluded from T2* and LIC summaries.`
    );
  }
  if (validVoxels === 0) {
    warnings.push("No voxels passed QC validity criteria.");
  }

  if (onProgress) onProgress(1);

  return {
    model,
    licCalibration,
    calibrationInfo: calInfo,
    echoTimesMs: Array.from(tesMs),
    maskSource,
    maskThresholdValue,
    counts: {
      eligibleVoxels,
      validVoxels,
      zeroRateVoxels,
      saturatedVoxels,
      firstEchoDominatedVoxels,
      lowR2Voxels,
      truncatedVoxels,
      licValidVoxels,
      aboveLicLimitVoxels,
    },
    wholeSummary,
    roiSummaries,
    histogram,
    medianDecayCurve,
    warnings,
    maps: {
      r2star: r2starMap,
      t2star: t2starMap,
      s0: s0Map,
      fitR2: fitR2Map,
      noiseFloor: noiseFloorMap,
      echoesUsed: echoesUsedMap,
      lic: finalLicMap,
      validityMask,
      usableMask,
    },
    exact: {
      r2star: r2starExact,
      t2star: t2starExact,
      s0: s0Exact,
      fitR2: fitR2Exact,
      noiseFloor: noiseFloorExact,
      lic: finalLicExact,
    },
  };
}
