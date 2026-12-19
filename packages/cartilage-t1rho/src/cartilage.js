/**
 * High-level volume pipeline for articular cartilage T1rho / T2 mapping,
 * compartment ROI statistics, decay curves, and optional bilaminar depth profiling.
 */

import {
  FIT_STATUS,
  createFitterWorkspace,
  fitVoxelCurve,
  parseRelaxationTimes,
} from "./fit.js";
import { computeLaminarZones } from "./laminar.js";

function quantileSorted(sorted, q) {
  const n = sorted.length;
  if (n === 0) return NaN;
  if (n === 1) return sorted[0];
  const pos = (n - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const frac = pos - lo;
  return sorted[lo] * (1 - frac) + sorted[hi] * frac;
}

function summarizeValues(values) {
  const n = values.length;
  if (n === 0) {
    return { count: 0, median: NaN, mean: NaN, sd: NaN, iqr: NaN, p10: NaN, p25: NaN, p75: NaN, p90: NaN };
  }
  const sorted = Float64Array.from(values).sort();
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += sorted[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i += 1) {
    const d = sorted[i] - mean;
    sq += d * d;
  }
  const sd = n > 1 ? Math.sqrt(sq / (n - 1)) : 0;
  const p10 = quantileSorted(sorted, 0.1);
  const p25 = quantileSorted(sorted, 0.25);
  const median = quantileSorted(sorted, 0.5);
  const p75 = quantileSorted(sorted, 0.75);
  const p90 = quantileSorted(sorted, 0.9);
  return { count: n, median, mean, sd, iqr: p75 - p25, p10, p25, p75, p90 };
}

/**
 * Compute percentile of positive finite values in frame 0 for automatic foreground masking.
 */
function percentilePositiveFrame(volume, nVoxels, frameIndex, q) {
  const offset = frameIndex * nVoxels;
  const vals = [];
  for (let i = 0; i < nVoxels; i += 1) {
    const v = volume[offset + i];
    if (Number.isFinite(v) && v > 0) vals.push(v);
  }
  if (vals.length === 0) return 0;
  vals.sort((a, b) => a - b);
  return quantileSorted(vals, q);
}

/**
 * Analyze a 4D cartilage MRI volume (Fortran/NIfTI layout: frame k starts at k * nx * ny * nz).
 *
 * @param {object} input
 * @param {Float32Array|Float64Array|Int16Array|Uint16Array|number[]} input.data - 4D volume data (nVoxels * nFrames)
 * @param {number[]} input.dims - [nx, ny, nz, nFrames]
 * @param {number[]} [input.spacingMm] - [dx, dy, dz] in mm
 * @param {number[][]} [input.affine] - optional 4x4 affine matrix (in mm)
 * @param {Int32Array|Uint8Array|Uint16Array|null} [input.mask] - optional 3D integer cartilage ROI mask
 * @param {Uint8Array|Int32Array|null} [input.boneMask] - optional 3D subchondral bone mask
 * @param {Record<number, string>} [input.roiNames] - optional display names by integer ROI label
 * @param {object} options
 * @param {"t1rho"|"t2"} [options.contrast="t1rho"]
 * @param {string|number[]} options.timesMs - spin-lock times (TSL) or echo times (TE) in ms
 * @param {"mono_nls"|"mono_offset_nls"|"mono_loglinear"} [options.model="mono_nls"]
 * @param {"no"|"yes"|boolean} [options.dropFirstEcho="no"]
 * @param {number} [options.r2Threshold=0.7]
 * @param {number} [options.minTimeMs=1]
 * @param {number} [options.maxTimeMs=250]
 * @param {number} [options.backgroundFraction=0.05]
 * @param {(fraction: number, message?: string) => void} [options.onProgress]
 */
export function analyzeCartilageVolume(input, options = {}) {
  const { data, dims, spacingMm = [1, 1, 1], affine = null, mask = null, boneMask = null, roiNames = {} } = input;
  if (!Array.isArray(dims) || dims.length < 4) {
    throw new Error("Expected 4D volume dimensions [nx, ny, nz, nFrames].");
  }
  const [nx, ny, nz, nFrames] = dims;
  const nVoxels = nx * ny * nz;
  if (!(nVoxels > 0) || !(nFrames >= 2)) {
    throw new Error(`Invalid 4D volume shape [${dims.join(", ")}].`);
  }
  if (!data || data.length < nVoxels * nFrames) {
    throw new Error(`Volume buffer length (${data?.length ?? 0}) is smaller than ${nVoxels * nFrames}.`);
  }
  if (mask && mask.length !== nVoxels) {
    throw new Error(`Cartilage mask voxel count (${mask.length}) does not match scan (${nVoxels}).`);
  }
  if (boneMask && boneMask.length !== nVoxels) {
    throw new Error(`Bone mask voxel count (${boneMask.length}) does not match scan (${nVoxels}).`);
  }

  const contrast = options.contrast ?? "t1rho";
  if (contrast !== "t1rho" && contrast !== "t2") {
    throw new Error(`Unsupported contrast '${contrast}'. Expected 't1rho' or 't2'.`);
  }
  const model = options.model ?? "mono_nls";
  const dropFirstEcho = options.dropFirstEcho === true || options.dropFirstEcho === "yes";
  const r2Threshold = options.r2Threshold ?? 0.7;
  const minTimeMs = options.minTimeMs ?? 1;
  const maxTimeMs = options.maxTimeMs ?? 250;
  const backgroundFraction = options.backgroundFraction ?? 0.05;
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;

  if (!Number.isFinite(backgroundFraction) || backgroundFraction < 0 || backgroundFraction > 0.5) {
    throw new Error("backgroundFraction must be in [0, 0.5].");
  }

  const parsedTimes = parseRelaxationTimes(options.timesMs);
  if (parsedTimes.rawTimes.length !== nFrames) {
    throw new Error(
      `Number of time points (${parsedTimes.rawTimes.length}) does not match 4D scan frame count (${nFrames}).`
    );
  }

  const allSortedTimes = parsedTimes.sortedTimes;
  const allSortOrder = parsedTimes.sortOrder;
  const startIdx = dropFirstEcho ? 1 : 0;
  const fittedTimes = allSortedTimes.slice(startIdx);
  const fittedFrames = allSortOrder.slice(startIdx);

  const ws = createFitterWorkspace(fittedTimes, {
    model,
    minTimeMs,
    maxTimeMs,
    r2Threshold,
  });

  const warnings = [];
  if (model === "mono_offset_nls" && fittedTimes.length <= 5) {
    warnings.push(
      `Baseline-offset 3-parameter fitting with ${fittedTimes.length} time points can have elevated variance; inspect R² and boundary-clamped counts.`
    );
  }

  // Build effective integer ROI mask
  let effectiveMask;
  let maskSource;
  let autoSignalThreshold = null;
  if (mask) {
    effectiveMask = new Int32Array(nVoxels);
    for (let i = 0; i < nVoxels; i += 1) {
      const v = Math.round(mask[i]);
      effectiveMask[i] = v > 0 ? v : 0;
    }
    maskSource = "provided";
  } else {
    effectiveMask = new Int32Array(nVoxels);
    const firstFrame = allSortOrder[0];
    const p99 = percentilePositiveFrame(data, nVoxels, firstFrame, 0.99);
    autoSignalThreshold = p99 * backgroundFraction;
    const baseOff = firstFrame * nVoxels;
    for (let i = 0; i < nVoxels; i += 1) {
      const v = data[baseOff + i];
      if (Number.isFinite(v) && v > autoSignalThreshold) {
        effectiveMask[i] = 1;
      }
    }
    maskSource = "auto_threshold";
    warnings.push(
      `No cartilage mask supplied; fitting auto-thresholded foreground (> ${(backgroundFraction * 100).toFixed(1)}% of P99 = ${autoSignalThreshold.toPrecision(4)}). Supply a cartilage mask for anatomical ROI quantification.`
    );
  }

  // Collect candidate voxel indices
  const candidateIndices = [];
  const roiLabelSet = new Set();
  for (let i = 0; i < nVoxels; i += 1) {
    const lbl = effectiveMask[i];
    if (lbl > 0) {
      candidateIndices.push(i);
      roiLabelSet.add(lbl);
    }
  }
  if (candidateIndices.length === 0) {
    throw new Error("No foreground cartilage voxels found inside the mask.");
  }

  // Optional laminar depth analysis (requires both cartilage mask and bone mask)
  let laminar = {
    applied: false,
    zoneMap: new Uint8Array(nVoxels),
    normDepthMap: new Float32Array(nVoxels),
    warnings: [],
    equidistantTieCount: 0,
    overlapCount: 0,
  };
  if (boneMask) {
    if (!mask) {
      warnings.push("Subchondral bone mask ignored because no cartilage ROI mask was supplied.");
    } else {
      laminar = computeLaminarZones({
        cartMask: effectiveMask,
        boneMask,
        dims: [nx, ny, nz],
        spacingMm,
        affine,
      });
      warnings.push(...laminar.warnings);
    }
  }

  // Output arrays (float64 internal for precision + float32 NIfTI export)
  const timeMapF64 = new Float64Array(nVoxels);
  const timeMap = new Float32Array(nVoxels);
  const rateMap = new Float32Array(nVoxels);
  const s0Map = new Float32Array(nVoxels);
  const r2Map = new Float32Array(nVoxels);
  const offsetMap = model === "mono_offset_nls" ? new Float32Array(nVoxels) : null;
  const statusMap = new Uint8Array(nVoxels);

  const mFitted = fittedFrames.length;
  const yBuf = new Float64Array(mFitted);
  const totalCandidates = candidateIndices.length;

  let validCount = 0;
  let lowR2Count = 0;
  let boundaryClampedCount = 0;
  let failedCount = 0;
  let skippedNonPositiveVoxels = 0;

  // Per-ROI accumulators
  const sortedLabels = Array.from(roiLabelSet).sort((a, b) => a - b);
  const makeBucket = () => ({
    totalVoxels: 0,
    validVoxels: 0,
    lowR2Voxels: 0,
    clampedVoxels: 0,
    failedVoxels: 0,
    times: [],
    rates: [],
    r2s: [],
    s0s: [],
    offsets: [],
    deepTimes: [],
    supTimes: [],
  });
  const allBucket = makeBucket();
  const roiBuckets = new Map(sortedLabels.map((lbl) => [lbl, makeBucket()]));

  const progressStep = Math.max(256, Math.floor(totalCandidates / 40));

  for (let c = 0; c < totalCandidates; c += 1) {
    if (onProgress && c % progressStep === 0) {
      onProgress(c / totalCandidates, `Fitting cartilage voxels (${c}/${totalCandidates})`);
    }
    const idx = candidateIndices[c];
    const lbl = effectiveMask[idx];
    const bucket = roiBuckets.get(lbl);
    bucket.totalVoxels += 1;
    allBucket.totalVoxels += 1;

    for (let k = 0; k < mFitted; k += 1) {
      yBuf[k] = data[fittedFrames[k] * nVoxels + idx];
    }

    const fit = fitVoxelCurve(yBuf, ws);
    statusMap[idx] = fit.status;
    if (fit.skippedNonPositive > 0) skippedNonPositiveVoxels += 1;

    // Preserve signed finite R^2 for every attempted voxel so negative R^2 fits remain distinguishable
    if (Number.isFinite(fit.r2)) {
      r2Map[idx] = fit.r2;
    }

    if (fit.status === FIT_STATUS.VALID) {
      validCount += 1;
      timeMapF64[idx] = fit.timeMs;
      timeMap[idx] = fit.timeMs;
      rateMap[idx] = fit.ratePerSec;
      s0Map[idx] = fit.s0;
      if (offsetMap) offsetMap[idx] = fit.offset;

      for (const b of [allBucket, bucket]) {
        b.validVoxels += 1;
        b.times.push(fit.timeMs);
        b.rates.push(fit.ratePerSec);
        b.r2s.push(fit.r2);
        b.s0s.push(fit.s0);
        if (offsetMap) b.offsets.push(fit.offset);
        if (laminar.applied) {
          const z = laminar.zoneMap[idx];
          if (z === 1) b.deepTimes.push(fit.timeMs);
          else if (z === 2) b.supTimes.push(fit.timeMs);
        }
      }
    } else if (fit.status === FIT_STATUS.LOW_R2) {
      lowR2Count += 1;
      bucket.lowR2Voxels += 1;
      allBucket.lowR2Voxels += 1;
    } else if (fit.status === FIT_STATUS.BOUNDARY_CLAMPED) {
      boundaryClampedCount += 1;
      bucket.clampedVoxels += 1;
      allBucket.clampedVoxels += 1;
    } else {
      failedCount += 1;
      bucket.failedVoxels += 1;
      allBucket.failedVoxels += 1;
    }
  }

  if (onProgress) onProgress(1, "Summarizing cartilage compartments");

  if (skippedNonPositiveVoxels > 0) {
    warnings.push(
      `Log-linear OLS skipped non-positive signal samples in ${skippedNonPositiveVoxels} voxels.`
    );
  }
  if (boundaryClampedCount / totalCandidates > 0.05) {
    warnings.push(
      `${boundaryClampedCount} of ${totalCandidates} voxels (${((100 * boundaryClampedCount) / totalCandidates).toFixed(1)}%) hit the [${minTimeMs}, ${maxTimeMs}] ms fit bounds and were excluded from ROI summaries.`
    );
  }
  if (validCount === 0) {
    warnings.push(
      "No voxels passed the R² and physiological bound criteria; check acquisition times, contrast, or R² threshold."
    );
  }

  // Build representative ROI median decay curve across ALL sorted frames (including dropped echo 1 if any)
  const validIndices = [];
  for (let c = 0; c < totalCandidates; c += 1) {
    const idx = candidateIndices[c];
    if (statusMap[idx] === FIT_STATUS.VALID) validIndices.push(idx);
  }
  const curveIndices = validIndices.length > 0 ? validIndices : candidateIndices;
  const medianObservedCurve = new Float64Array(nFrames);
  const frameScratch = new Float64Array(curveIndices.length);
  for (let f = 0; f < nFrames; f += 1) {
    const fOff = allSortOrder[f] * nVoxels;
    let cnt = 0;
    for (let j = 0; j < curveIndices.length; j += 1) {
      const v = data[fOff + curveIndices[j]];
      if (Number.isFinite(v)) {
        frameScratch[cnt] = v;
        cnt += 1;
      }
    }
    if (cnt > 0) {
      const slice = frameScratch.subarray(0, cnt).sort();
      medianObservedCurve[f] = quantileSorted(slice, 0.5);
    } else {
      medianObservedCurve[f] = NaN;
    }
  }

  // Fit the representative median curve over the fitted frames for plotting
  const medianFitInput = medianObservedCurve.subarray(startIdx);
  const medianCurveFit = fitVoxelCurve(medianFitInput, ws);
  const medianFittedCurve = new Float64Array(nFrames);
  if (Number.isFinite(medianCurveFit.timeMs) && Number.isFinite(medianCurveFit.s0)) {
    for (let f = 0; f < nFrames; f += 1) {
      medianFittedCurve[f] =
        medianCurveFit.s0 * Math.exp(-allSortedTimes[f] / medianCurveFit.timeMs) +
        (model === "mono_offset_nls" ? medianCurveFit.offset : 0);
    }
  } else {
    medianFittedCurve.fill(NaN);
  }

  let voxelVolumeMm3 = spacingMm[0] * spacingMm[1] * spacingMm[2];
  if (affine && affine.length >= 3) {
    const det =
      affine[0][0] * (affine[1][1] * affine[2][2] - affine[1][2] * affine[2][1]) -
      affine[0][1] * (affine[1][0] * affine[2][2] - affine[1][2] * affine[2][0]) +
      affine[0][2] * (affine[1][0] * affine[2][1] - affine[1][1] * affine[2][0]);
    if (Number.isFinite(det) && Math.abs(det) > 0) {
      voxelVolumeMm3 = Math.abs(det);
    }
  }
  const formatBucket = (label, name, b) => {
    const tStats = summarizeValues(b.times);
    const rStats = summarizeValues(b.rates);
    const r2Stats = summarizeValues(b.r2s);
    const s0Stats = summarizeValues(b.s0s);
    const offStats = offsetMap ? summarizeValues(b.offsets) : null;
    const deepStats = laminar.applied ? summarizeValues(b.deepTimes) : null;
    const supStats = laminar.applied ? summarizeValues(b.supTimes) : null;
    const laminarDeltaMs =
      laminar.applied && Number.isFinite(supStats.median) && Number.isFinite(deepStats.median)
        ? supStats.median - deepStats.median
        : NaN;

    return {
      label,
      name,
      totalVoxels: b.totalVoxels,
      validVoxels: b.validVoxels,
      retainedPct: b.totalVoxels > 0 ? (100 * b.validVoxels) / b.totalVoxels : 0,
      lowR2Voxels: b.lowR2Voxels,
      clampedVoxels: b.clampedVoxels,
      failedVoxels: b.failedVoxels,
      volumeMm3: b.totalVoxels * voxelVolumeMm3,
      validVolumeMm3: b.validVoxels * voxelVolumeMm3,
      medianTimeMs: tStats.median,
      meanTimeMs: tStats.mean,
      sdTimeMs: tStats.sd,
      iqrTimeMs: tStats.iqr,
      p10TimeMs: tStats.p10,
      p90TimeMs: tStats.p90,
      medianRatePerSec: rStats.median,
      medianR2: r2Stats.median,
      medianS0: s0Stats.median,
      medianOffset: offStats ? offStats.median : NaN,
      deepVoxels: deepStats ? deepStats.count : 0,
      deepMedianMs: deepStats ? deepStats.median : NaN,
      superficialVoxels: supStats ? supStats.count : 0,
      superficialMedianMs: supStats ? supStats.median : NaN,
      laminarDeltaMs,
    };
  };

  const compartments = [
    formatBucket(0, maskSource === "provided" ? "All Cartilage" : "Auto Foreground", allBucket),
  ];
  if (maskSource === "provided" && sortedLabels.length > 1) {
    for (const lbl of sortedLabels) {
      const name = roiNames[lbl] ?? `ROI ${lbl}`;
      compartments.push(formatBucket(lbl, name, roiBuckets.get(lbl)));
    }
  } else if (maskSource === "provided" && sortedLabels.length === 1) {
    const lbl = sortedLabels[0];
    if (roiNames[lbl]) compartments[0].name = roiNames[lbl];
  }

  return {
    contrast,
    model,
    dropFirstEcho,
    allSortedTimes: Array.from(allSortedTimes),
    fittedTimes: Array.from(fittedTimes),
    maskSource,
    autoSignalThreshold,
    voxelVolumeMm3,
    laminarApplied: laminar.applied,
    laminarEquidistantTies: laminar.equidistantTieCount,
    counts: {
      totalMasked: totalCandidates,
      valid: validCount,
      lowR2: lowR2Count,
      boundaryClamped: boundaryClampedCount,
      failed: failedCount,
      skippedNonPositiveVoxels,
    },
    compartments,
    decayCurve: {
      timesMs: Array.from(allSortedTimes),
      fittedMask: Array.from(allSortedTimes, (_, idx) =>
        idx >= startIdx && (model !== "mono_loglinear" || medianObservedCurve[idx] > 0)
      ),
      observedMedian: Array.from(medianObservedCurve),
      fittedCurve: Array.from(medianFittedCurve),
      curveFitTimeMs: medianCurveFit.timeMs,
      curveFitR2: medianCurveFit.r2,
    },
    warnings,
    maps: {
      timeMapF64,
      timeMap,
      rateMap,
      s0Map,
      r2Map,
      offsetMap,
      statusMap,
      laminarZoneMap: laminar.applied ? laminar.zoneMap : null,
      laminarDepthMap: laminar.applied ? laminar.normDepthMap : null,
    },
  };
}
