// @neurodesk/b1-b0-mapping: Quantitative MRI B1+ (AFI, DAM, Bloch-Siegert) & Dual-Echo B0 engine.

import { fft1d, fft3d } from "./fft.js";
import { maskedGaussianSmooth3D, voxelSpacingFromAffine } from "./smooth.js";
import { unwrapLaplacian3D, unwrapLaplacianCongruent3D, unwrapSunwrap, wrapPhaseDiff, wrapPhaseRad } from "./unwrap.js";
import { computeB1Afi, computeB1BlochSiegert, computeB1Dam } from "./b1.js";
import { computeB0DualEcho, convertPhaseToRadians, detectPhaseUnits, GAMMA_PROTON_MHZ_PER_T } from "./b0.js";

export { fieldMapSettings, fieldMapRequired } from "./acquisition.js";

export {
  fft1d,
  fft3d,
  maskedGaussianSmooth3D,
  voxelSpacingFromAffine,
  unwrapLaplacian3D,
  unwrapLaplacianCongruent3D,
  unwrapSunwrap,
  wrapPhaseDiff,
  wrapPhaseRad,
  computeB1Afi,
  computeB1Dam,
  computeB1BlochSiegert,
  detectPhaseUnits,
  convertPhaseToRadians,
  computeB0DualEcho,
  GAMMA_PROTON_MHZ_PER_T,
};

export const DEFAULT_FIELD_MAP_OPTIONS = {
  mode: "b1_afi",
  nominalFlipDeg: 60,
  tr1Ms: 20,
  tr2Ms: 100,
  bsPhaseInput: "pair",
  bsPolarity: "positive",
  bsConstantRadPerUt2: 0.007401,
  nominalB1Ut: 0,
  deltaTeMs: 2.46,
  fieldStrengthT: 3.0,
  phaseUnits: "auto",
  unwrapMethod: "laplacian_congruent",
  separateEchoUnwrap: false,
  maskThresholdFraction: 0.1,
  smoothingFwhmMm: 6,
};

/**
 * Exact linear-interpolation percentile matching NumPy/MATLAB prctile(x, p) over finite values.
 */
export function percentileFinite(values, p) {
  const finite = [];
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i];
    if (Number.isFinite(v)) finite.push(v);
  }
  if (finite.length === 0) return NaN;
  finite.sort((a, b) => a - b);
  const rank = (p / 100) * (finite.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return finite[lo];
  const frac = rank - lo;
  return finite[lo] + frac * (finite[hi] - finite[lo]);
}

/**
 * Build automatic tissue mask using ref > thresholdFraction * p99(ref) over ALL finite voxels.
 */
export function buildAutoMask(refVolume, thresholdFraction = 0.1) {
  if (!Number.isFinite(thresholdFraction) || thresholdFraction < 0 || thresholdFraction >= 1) {
    throw new Error(`maskThresholdFraction (${thresholdFraction}) must be in [0, 1).`);
  }
  const n = refVolume.length;
  const mask = new Uint8Array(n);
  const p99 = percentileFinite(refVolume, 99);
  if (!Number.isFinite(p99) || p99 <= 0) {
    throw new Error("Reference magnitude volume has no positive intensities for automatic masking.");
  }
  const thresh = thresholdFraction * p99;
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    if (Number.isFinite(refVolume[i]) && refVolume[i] > thresh) {
      mask[i] = 1;
      count += 1;
    }
  }
  return { mask, threshold: thresh, p99, count };
}

function summarizeValues(values) {
  const n = values.length;
  if (n === 0) {
    return { n: 0, mean: null, sd: null, median: null, p25: null, p75: null, p5: null, p95: null };
  }
  const sorted = Float64Array.from(values).sort();
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += sorted[i];
  const mean = sum / n;
  let varSum = 0;
  for (let i = 0; i < n; i += 1) {
    const d = sorted[i] - mean;
    varSum += d * d;
  }
  const sd = n > 1 ? Math.sqrt(varSum / (n - 1)) : 0;
  const q = (pct) => {
    const rank = (pct / 100) * (n - 1);
    const lo = Math.floor(rank);
    const hi = Math.ceil(rank);
    return lo === hi ? sorted[lo] : sorted[lo] + (rank - lo) * (sorted[hi] - sorted[lo]);
  };
  return {
    n,
    mean,
    sd,
    median: q(50),
    p25: q(25),
    p75: q(75),
    p5: q(5),
    p95: q(95),
  };
}

export function computeRoiStatistics(primaryMap, secondaryMap, labelMask, validityMask) {
  const n = primaryMap.length;
  const labelIds = new Set();
  for (let i = 0; i < n; i += 1) {
    if (labelMask[i] > 0) labelIds.add(labelMask[i]);
  }
  const sortedLabels = [...labelIds].sort((a, b) => a - b);

  const buildRow = (label, predicate) => {
    const vals1 = [];
    const vals2 = [];
    let masked = 0;
    let ood = 0;
    for (let i = 0; i < n; i += 1) {
      if (!predicate(i)) continue;
      masked += 1;
      if (validityMask[i] === 2) ood += 1;
      if (validityMask[i] === 1 && Number.isFinite(primaryMap[i])) vals1.push(primaryMap[i]);
      if (secondaryMap && validityMask[i] === 1 && Number.isFinite(secondaryMap[i])) vals2.push(secondaryMap[i]);
    }
    const s1 = summarizeValues(vals1);
    const s2 = secondaryMap ? summarizeValues(vals2) : null;
    return {
      label,
      maskedVoxels: masked,
      validVoxels: s1.n,
      outOfDomainVoxels: ood,
      outOfDomainPct: masked > 0 ? (100 * ood) / masked : 0,
      primary: s1,
      secondary: s2,
    };
  };

  const rows = [buildRow("Whole Mask", (i) => labelMask[i] > 0)];
  if (sortedLabels.length > 1 || (sortedLabels.length === 1 && sortedLabels[0] !== 1)) {
    for (const id of sortedLabels) {
      rows.push(buildRow(`ROI ${id}`, (i) => labelMask[i] === id));
    }
  }
  return rows;
}

export function buildHistogram(values, mask, bins = 40) {
  const finite = [];
  for (let i = 0; i < values.length; i += 1) {
    if (mask[i] && Number.isFinite(values[i])) finite.push(values[i]);
  }
  if (finite.length === 0) return { centers: [], counts: [], min: 0, max: 0 };
  finite.sort((a, b) => a - b);
  const lo = finite[Math.floor(0.01 * (finite.length - 1))];
  const hi = finite[Math.ceil(0.99 * (finite.length - 1))];
  const min = lo;
  const max = hi > lo ? hi : lo + 1e-6;
  const step = (max - min) / bins;
  const counts = new Array(bins).fill(0);
  const centers = new Array(bins);
  for (let b = 0; b < bins; b += 1) centers[b] = min + (b + 0.5) * step;
  for (let i = 0; i < finite.length; i += 1) {
    const b = Math.max(0, Math.min(bins - 1, Math.floor((finite[i] - min) / step)));
    counts[b] += 1;
  }
  return { centers, counts, min, max };
}

function csvNum(value) {
  if (value == null || (typeof value === "number" && !Number.isFinite(value))) return "";
  const s = String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csvText(value) {
  if (value == null) return "";
  let s = String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function buildMetricsCsv(result) {
  const isB0 = result.mode === "b0_dual_echo";
  const isBsNoRel = result.mode === "b1_bloch_siegert" && !result.maps.b1Relative;
  const primaryUnit = isB0 ? "b0_hz" : isBsNoRel ? "b1_peak_uT" : "b1_relative";
  const secondaryUnit = isB0 ? "b0_ppm" : isBsNoRel ? "b1_peak_raw_uT" : "b1_raw";
  const header = [
    "roi",
    "masked_voxels",
    "valid_voxels",
    "out_of_domain_voxels",
    "out_of_domain_pct",
    `${primaryUnit}_median`,
    `${primaryUnit}_p25`,
    `${primaryUnit}_p75`,
    `${primaryUnit}_mean`,
    `${primaryUnit}_sd`,
    `${secondaryUnit}_median`,
  ];
  const lines = [header.join(",")];
  for (const r of result.roiRows) {
    lines.push(
      [
        csvText(r.label),
        csvNum(r.maskedVoxels),
        csvNum(r.validVoxels),
        csvNum(r.outOfDomainVoxels),
        csvNum(r.outOfDomainPct.toFixed(3)),
        csvNum(r.primary.median != null ? r.primary.median.toFixed(6) : ""),
        csvNum(r.primary.p25 != null ? r.primary.p25.toFixed(6) : ""),
        csvNum(r.primary.p75 != null ? r.primary.p75.toFixed(6) : ""),
        csvNum(r.primary.mean != null ? r.primary.mean.toFixed(6) : ""),
        csvNum(r.primary.sd != null ? r.primary.sd.toFixed(6) : ""),
        csvNum(r.secondary?.median != null ? r.secondary.median.toFixed(6) : ""),
      ].join(",")
    );
  }
  return `${lines.join("\n")}\n`;
}

/**
 * Unified pure-JS B1+/B0 field-mapping entry point operating on Float64 volume arrays.
 */
export function analyzeFieldMap({
  primaryFrames,
  secondaryFrames = null,
  magnitudeFrames = null,
  labelMask = null,
  dims,
  affine,
  options: rawOptions = {},
}) {
  const options = { ...DEFAULT_FIELD_MAP_OPTIONS, ...rawOptions };
  const [nx, ny, nz] = dims;
  const total = nx * ny * nz;
  const spacingMm = voxelSpacingFromAffine(affine);
  const warnings = [];

  if (!Array.isArray(primaryFrames) || primaryFrames.length < 1) {
    throw new Error("Primary volume is required.");
  }
  if (secondaryFrames && primaryFrames.length > 1) {
    throw new Error("Supply either a single 4D primary volume OR two separate 3D primary/secondary volumes, not both.");
  }

  let vol1 = primaryFrames[0];
  let vol2 = null;
  if (secondaryFrames && secondaryFrames.length > 0) {
    if (secondaryFrames.length > 1) {
      throw new Error("Secondary input must be a single 3D volume.");
    }
    vol2 = secondaryFrames[0];
  } else if (primaryFrames.length >= 2) {
    if (primaryFrames.length > 2 && options.mode !== "b0_dual_echo") {
      throw new Error(
        `Primary 4D volume has ${primaryFrames.length} frames; expected exactly 2 frames for ${options.mode}.`
      );
    }
    vol2 = primaryFrames[1];
    if (primaryFrames.length > 2) {
      warnings.push(
        `Primary 4D phase volume has ${primaryFrames.length} echoes; using echoes 1 and 2 for dual-echo B0 mapping.`
      );
    }
  }

  const mag1 = magnitudeFrames?.[0] ?? null;
  const mag2 = magnitudeFrames?.[1] ?? null;

  // Resolve tissue/ROI mask
  let effectiveLabels;
  let binaryMask;
  let maskSource;
  if (labelMask) {
    if (labelMask.length !== total) throw new Error("Mask dimensions do not match primary image.");
    effectiveLabels = new Uint16Array(total);
    binaryMask = new Uint8Array(total);
    let count = 0;
    for (let i = 0; i < total; i += 1) {
      const v = labelMask[i];
      if (!Number.isInteger(v) || v < 0 || v > 65535) {
        throw new Error("Mask must contain integer labels in 0..65535.");
      }
      effectiveLabels[i] = v;
      if (v > 0) {
        binaryMask[i] = 1;
        count += 1;
      }
    }
    if (count === 0) throw new Error("Supplied mask contains zero foreground voxels.");
    maskSource = "user_mask";
  } else if (options.mode === "b1_afi" || options.mode === "b1_dam") {
    const auto = buildAutoMask(vol1, options.maskThresholdFraction);
    binaryMask = auto.mask;
    effectiveLabels = Uint16Array.from(binaryMask);
    maskSource = `auto_primary_p99_${options.maskThresholdFraction}`;
  } else if (mag1) {
    const auto = buildAutoMask(mag1, options.maskThresholdFraction);
    binaryMask = auto.mask;
    effectiveLabels = Uint16Array.from(binaryMask);
    maskSource = `auto_magnitude_p99_${options.maskThresholdFraction}`;
  } else {
    binaryMask = new Uint8Array(total).fill(1);
    effectiveLabels = new Uint16Array(total).fill(1);
    maskSource = "full_volume_no_magnitude";
    warnings.push("No magnitude image or mask supplied; computing across the full volume.");
  }

  let modeRes;
  let resolvedPhaseUnits = null;
  let maps;
  let primaryStatsMap;
  let secondaryStatsMap;

  if (options.mode === "b1_afi") {
    if (!vol2) {
      throw new Error("AFI B1+ mapping requires both TR1 and TR2 volumes (either a 4D TB1AFI image or two 3D images).");
    }
    modeRes = computeB1Afi(vol1, vol2, binaryMask, dims, spacingMm, {
      nominalFlipDeg: options.nominalFlipDeg,
      tr1Ms: options.tr1Ms,
      tr2Ms: options.tr2Ms,
      smoothingFwhmMm: options.smoothingFwhmMm,
    });
    warnings.push(...modeRes.warnings);
    maps = {
      b1Relative: modeRes.b1Relative,
      b1Raw: modeRes.b1Raw,
      usableMask: modeRes.usableMask,
      validityMask: modeRes.validityMask,
    };
    primaryStatsMap = modeRes.b1Relative;
    secondaryStatsMap = modeRes.b1Raw;
  } else if (options.mode === "b1_dam") {
    if (!vol2) {
      throw new Error("DAM B1+ mapping requires both α and 2α volumes (either a 4D TB1DAM image or two 3D images).");
    }
    modeRes = computeB1Dam(vol1, vol2, binaryMask, dims, spacingMm, {
      nominalFlipDeg: options.nominalFlipDeg,
      smoothingFwhmMm: options.smoothingFwhmMm,
    });
    warnings.push(...modeRes.warnings);
    maps = {
      b1Relative: modeRes.b1Relative,
      b1Raw: modeRes.b1Raw,
      usableMask: modeRes.usableMask,
      validityMask: modeRes.validityMask,
    };
    primaryStatsMap = modeRes.b1Relative;
    secondaryStatsMap = modeRes.b1Raw;
  } else if (options.mode === "b1_bloch_siegert") {
    const detected = detectPhaseUnits(vol2 ? [vol1, vol2] : [vol1], options.phaseUnits);
    resolvedPhaseUnits = detected.resolvedPhaseUnits;
    if (detected.note) warnings.push(detected.note);
    const c1 = convertPhaseToRadians(vol1, resolvedPhaseUnits);
    const c2 = vol2 ? convertPhaseToRadians(vol2, resolvedPhaseUnits) : null;
    modeRes = computeB1BlochSiegert(c1.radians, c2 ? c2.radians : null, mag1, binaryMask, dims, spacingMm, {
      bsPhaseInput: options.bsPhaseInput,
      bsPolarity: options.bsPolarity,
      bsConstantRadPerUt2: options.bsConstantRadPerUt2,
      nominalB1Ut: options.nominalB1Ut,
      unwrapMethod: options.unwrapMethod,
      smoothingFwhmMm: options.smoothingFwhmMm,
    });
    warnings.push(...modeRes.warnings);
    maps = {
      b1PeakUt: modeRes.b1PeakUt,
      b1PeakRaw: modeRes.b1PeakRaw,
      b1Relative: modeRes.b1Relative,
      b1Raw: modeRes.b1Raw,
      usableMask: modeRes.usableMask,
      validityMask: modeRes.validityMask,
    };
    primaryStatsMap = modeRes.b1Relative ?? modeRes.b1PeakUt;
    secondaryStatsMap = modeRes.b1Raw ?? modeRes.b1PeakRaw;
  } else if (options.mode === "b0_dual_echo") {
    const detected = detectPhaseUnits(vol2 ? [vol1, vol2] : [vol1], options.phaseUnits);
    resolvedPhaseUnits = detected.resolvedPhaseUnits;
    if (detected.note) warnings.push(detected.note);
    const c1 = convertPhaseToRadians(vol1, resolvedPhaseUnits);
    const c2 = vol2 ? convertPhaseToRadians(vol2, resolvedPhaseUnits) : null;
    modeRes = computeB0DualEcho(c1.radians, c2 ? c2.radians : null, mag1, mag2, binaryMask, dims, spacingMm, {
      deltaTeMs: options.deltaTeMs,
      fieldStrengthT: options.fieldStrengthT,
      unwrapMethod: options.unwrapMethod,
      separateEchoUnwrap: options.separateEchoUnwrap,
      smoothingFwhmMm: options.smoothingFwhmMm,
    });
    warnings.push(...modeRes.warnings);
    maps = {
      b0Hz: modeRes.b0Hz,
      b0HzRaw: modeRes.b0HzRaw,
      b0Ppm: modeRes.b0Ppm,
      unwrappedPhaseRad: modeRes.unwrappedPhaseRad,
      usableMask: modeRes.usableMask,
      validityMask: modeRes.validityMask,
    };
    primaryStatsMap = modeRes.b0Hz;
    secondaryStatsMap = modeRes.b0Ppm;
  } else {
    throw new Error(
      `Unsupported mode '${options.mode}'. Expected 'b1_afi', 'b1_dam', 'b1_bloch_siegert', or 'b0_dual_echo'.`
    );
  }

  const roiRows = computeRoiStatistics(primaryStatsMap, secondaryStatsMap, effectiveLabels, maps.validityMask);
  const histogram = buildHistogram(primaryStatsMap, maps.usableMask, 40);

  return {
    mode: options.mode,
    options,
    dims,
    spacingMm,
    maskSource,
    resolvedPhaseUnits,
    maps,
    roiRows,
    histogram,
    summary: {
      mode: options.mode,
      dims,
      spacingMm,
      maskSource,
      resolvedPhaseUnits,
      maskedVoxels: modeRes.maskedCount,
      validVoxels: modeRes.validCount,
      outOfDomainVoxels: modeRes.outOfDomainCount,
      primaryMedian: roiRows[0].primary.median,
      primaryP25: roiRows[0].primary.p25,
      primaryP75: roiRows[0].primary.p75,
      secondaryMedian: roiRows[0].secondary?.median ?? null,
    },
    warnings,
  };
}
