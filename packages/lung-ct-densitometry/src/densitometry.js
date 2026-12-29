import { computeRegionDensitometry, voxelAirFraction } from "./stats.js";
import { computeVoxelVolumeMm3, segmentLungAuto } from "./segment.js";

/**
 * Published 4-compartment lung aeration HU cutoffs:
 * - clinical_gattinoni: Gattinoni et al., Am J Respir Crit Care Med 2001;164(9):1701-1711
 * - preclinical_murine: Mecozzi et al., Scientific Reports 2020;10:18735 (doi:10.1038/s41598-020-71293-3)
 */
export const AERATION_PRESETS = Object.freeze({
  clinical_gattinoni: Object.freeze({
    id: "clinical_gattinoni",
    label: "Clinical / Gattinoni (-900 / -500 / -100 HU)",
    hyperHu: -900,
    normUpperHu: -500,
    nonAeratedHu: -100,
  }),
  preclinical_murine: Object.freeze({
    id: "preclinical_murine",
    label: "Preclinical murine / Mecozzi (-860 / -435 / -121 HU)",
    hyperHu: -860,
    normUpperHu: -435,
    nonAeratedHu: -121,
  }),
});

/**
 * Resolve and strictly validate 4-compartment aeration thresholds.
 */
export function resolveAerationThresholds(options = {}) {
  const preset = options.aerationPreset ?? "clinical_gattinoni";
  if (preset === "clinical_gattinoni" || preset === "preclinical_murine") {
    return { ...AERATION_PRESETS[preset] };
  }
  if (preset !== "custom") {
    throw new Error(`Unsupported aerationPreset "${preset}".`);
  }
  const hyperHu = Number(options.hyperHu ?? -900);
  const normUpperHu = Number(options.normUpperHu ?? -500);
  const nonAeratedHu = Number(options.nonAeratedHu ?? -100);
  if (!Number.isFinite(hyperHu) || !Number.isFinite(normUpperHu) || !Number.isFinite(nonAeratedHu)) {
    throw new Error("Custom aeration HU cutoffs must be finite numbers.");
  }
  if (!(hyperHu < normUpperHu && normUpperHu < nonAeratedHu)) {
    throw new Error(
      `Custom aeration cutoffs must satisfy hyperHu (${hyperHu}) < normUpperHu (${normUpperHu}) < nonAeratedHu (${nonAeratedHu}).`
    );
  }
  return {
    id: "custom",
    label: `Custom (${hyperHu} / ${normUpperHu} / ${nonAeratedHu} HU)`,
    hyperHu,
    normUpperHu,
    nonAeratedHu,
  };
}

/**
 * Sample global HU calibration checks (minimum finite HU + approximate 1st percentile)
 * without allocating a full-volume sort buffer.
 */
function checkHuCalibration(huData) {
  const n = huData.length;
  let minFinite = Infinity;
  let maxFinite = -Infinity;
  let finiteCount = 0;

  // Deterministic stride sample (<= 262,144 samples) for global 1st-percentile air calibration check
  const stride = Math.max(1, Math.floor(n / 262144));
  const sample = [];

  for (let i = 0; i < n; i++) {
    const h = huData[i];
    if (!Number.isFinite(h)) continue;
    finiteCount++;
    if (h < minFinite) minFinite = h;
    if (h > maxFinite) maxFinite = h;
    if (i % stride === 0) sample.push(h);
  }

  if (finiteCount === 0) {
    throw new Error("CT volume contains no finite voxel intensities.");
  }
  if (minFinite >= -100) {
    throw new Error(
      `Volume contains no negative Hounsfield Unit values (minimum = ${minFinite.toFixed(1)}). ` +
        "Expected a HU-calibrated CT volume where air is near -1000 HU."
    );
  }

  sample.sort((a, b) => a - b);
  const p01Idx = Math.min(sample.length - 1, Math.floor(0.01 * (sample.length - 1)));
  const globalP01Hu = sample[p01Idx];

  return { minFinite, maxFinite, finiteCount, globalNonFinite: n - finiteCount, globalP01Hu };
}

/**
 * Full 3D quantitative lung CT / micro-CT densitometry pipeline.
 *
 * @param {{
 *   data: ArrayLike<number>,
 *   dims: [number, number, number],
 *   affine?: number[][],
 *   spacingMm?: [number, number, number],
 *   mask?: ArrayLike<number> | null,
 * }} input
 * @param {{
 *   aerationPreset?: "clinical_gattinoni" | "preclinical_murine" | "custom",
 *   hyperHu?: number,
 *   normUpperHu?: number,
 *   nonAeratedHu?: number,
 *   autoUpperHu?: number,
 *   autoLowerHu?: number,
 *   fillHoles2d?: boolean | "yes" | "no",
 *   minSecondComponentRatio?: number,
 *   onProgress?: (frac: number) => void,
 * }} [options]
 */
export function analyzeLungCtVolume(input, options = {}) {
  const { data, dims, affine = null, spacingMm = null, mask: suppliedMask = null } = input;
  if (!data || !Array.isArray(dims) || dims.length !== 3) {
    throw new Error("Expected 3D CT volume with data and dims=[nx, ny, nz].");
  }
  const [nx, ny, nz] = dims;
  const nVoxels = nx * ny * nz;
  if (!Number.isInteger(nx) || nx < 2 || !Number.isInteger(ny) || ny < 2 || !Number.isInteger(nz) || nz < 2) {
    throw new Error(`Unsupported 3D CT dimensions: ${dims.join("x")}.`);
  }
  if (data.length !== nVoxels) {
    throw new Error(`CT volume length (${data.length}) does not match dimensions (${nx}x${ny}x${nz}).`);
  }
  if (suppliedMask && suppliedMask.length !== nVoxels) {
    throw new Error(`Lung mask length (${suppliedMask.length}) does not match CT dimensions (${nx}x${ny}x${nz}).`);
  }

  const onProgress = typeof options.onProgress === "function" ? options.onProgress : null;
  const thresholds = resolveAerationThresholds(options);
  const voxelVolumeMm3 = computeVoxelVolumeMm3(affine, spacingMm);
  const cal = checkHuCalibration(data);
  if (onProgress) onProgress(0.05);

  const warnings = [];
  if (cal.globalP01Hu < -1150 || cal.globalP01Hu > -750) {
    warnings.push(
      `Global 1st-percentile intensity (${cal.globalP01Hu.toFixed(0)} HU) is outside [-1150, -750] HU; verify scanner air-HU calibration.`
    );
  }

  let activeMask;
  let autoSegmented = false;
  let segInfo = null;

  if (suppliedMask) {
    activeMask = suppliedMask;
  } else {
    autoSegmented = true;
    segInfo = segmentLungAuto(data, dims, {
      affine,
      autoUpperHu: options.autoUpperHu ?? -200,
      autoLowerHu: options.autoLowerHu ?? -1050,
      fillHoles2d: options.fillHoles2d ?? "yes",
      minSecondComponentRatio: options.minSecondComponentRatio ?? 0.35,
      onProgress: onProgress ? (f) => onProgress(0.05 + 0.55 * f) : null,
    });
    activeMask = segInfo.mask;
    if (segInfo.isStronglyOblique) {
      warnings.push(
        `Scan affine is strongly oblique (max |cos Z| = ${segInfo.maxAbsCosZ.toFixed(2)}); slice-wise exterior-air removal ran along axis ${segInfo.axialAxis}.`
      );
    }
    const upperUsed = Number(options.autoUpperHu ?? -200);
    warnings.push(
      `Preliminary automatic HU-threshold mask (<= ${upperUsed} HU) excludes dense pleural-attached tissue above ${upperUsed} HU and includes central airways; supply an anatomical lung mask for consolidated or fibrotic non-aerated quantification.`
    );
    if (
      segInfo.keptComponents.length === 1 &&
      segInfo.topComponents.length > 1 &&
      segInfo.topComponents[1] >= 0.05 * segInfo.topComponents[0]
    ) {
      const pct2 = ((100 * segInfo.topComponents[1]) / segInfo.topComponents[0]).toFixed(1);
      warnings.push(
        `Automatic segmentation retained only the largest 3D air component (${segInfo.topComponents[0]} voxels) and excluded a second component (${segInfo.topComponents[1]} voxels, ${pct2}% of largest); if a smaller or collapsed lung was dropped, lower the second-component ratio or supply a lung mask.`
      );
    }
    const maxKeptVoxels = segInfo.keptComponents[0] ?? 0;
    const minRatio = Number(options.minSecondComponentRatio ?? 0.35);
    const minWarnDropVoxels = maxKeptVoxels * minRatio;
    for (const dropped of segInfo.droppedFillComponents ?? []) {
      if (dropped.voxels >= minWarnDropVoxels) {
        const dropVolMl = (dropped.voxels * voxelVolumeMm3) / 1000;
        const dropVolText = dropVolMl >= 10 ? `${dropVolMl.toFixed(0)} mL` : `${dropVolMl.toFixed(2)} mL`;
        warnings.push(
          `Excluded a border-fill-adjacent air component (${dropVolText}, ${dropped.voxels} voxels) smaller than the enclosed lung because ${(dropped.veryLowHuFrac * 100).toFixed(0)}% of its voxels were <= -900 HU; review the lung mask overlay to verify no lung region was dropped.`
        );
      }
    }
  }

  if (onProgress) onProgress(0.65);

  // Collect voxel indices for Whole Lung and each distinct positive integer ROI label
  const roiCounts = new Map();
  let wholeCount = 0;

  for (let i = 0; i < nVoxels; i++) {
    const raw = activeMask[i];
    if (!Number.isFinite(raw)) continue;
    const lbl = Math.round(raw);
    if (lbl > 0) {
      wholeCount++;
      roiCounts.set(lbl, (roiCounts.get(lbl) ?? 0) + 1);
    }
  }

  if (wholeCount === 0) {
    throw new Error("The supplied lung mask contains no positive integer labels.");
  }

  const sortedLabels = Array.from(roiCounts.keys()).sort((a, b) => a - b);
  const wholeIndices = new Int32Array(wholeCount);
  const roiIndexArrays = new Map();
  const roiCursors = new Map();
  const trackPerRoi = sortedLabels.length > 1;
  if (trackPerRoi) {
    for (const lbl of sortedLabels) {
      roiIndexArrays.set(lbl, new Int32Array(roiCounts.get(lbl)));
      roiCursors.set(lbl, 0);
    }
  }

  // Output 3D maps: aerationMap (uint8: 0=bg, 1=hyper, 2=norm, 3=poor, 4=non),
  // airFractionMap (float32: 0..1 inside lung, 0 outside),
  // lungMask (Uint8Array / Uint16Array / Int32Array sized to preserve all valid positive ROI labels without clamping)
  const maxLabel = sortedLabels[sortedLabels.length - 1];
  const aerationMap = new Uint8Array(nVoxels);
  const airFractionMap = new Float32Array(nVoxels);
  const lungMaskOut =
    maxLabel <= 255
      ? new Uint8Array(nVoxels)
      : maxLabel <= 65535
        ? new Uint16Array(nVoxels)
        : new Int32Array(nVoxels);
  const { hyperHu, normUpperHu, nonAeratedHu } = thresholds;

  let wCur = 0;
  for (let i = 0; i < nVoxels; i++) {
    const raw = activeMask[i];
    if (!Number.isFinite(raw)) continue;
    const lbl = Math.round(raw);
    if (lbl <= 0) continue;

    wholeIndices[wCur++] = i;
    lungMaskOut[i] = lbl;
    if (trackPerRoi) {
      const arr = roiIndexArrays.get(lbl);
      const pos = roiCursors.get(lbl);
      arr[pos] = i;
      roiCursors.set(lbl, pos + 1);
    }

    const h = data[i];
    if (Number.isFinite(h)) {
      if (h < hyperHu) aerationMap[i] = 1;
      else if (h < normUpperHu) aerationMap[i] = 2;
      else if (h < nonAeratedHu) aerationMap[i] = 3;
      else aerationMap[i] = 4;
      airFractionMap[i] = voxelAirFraction(h);
    }
  }

  if (onProgress) onProgress(0.8);

  const wholeStats = computeRegionDensitometry(data, wholeIndices, voxelVolumeMm3, thresholds, {
    includeHistogram: true,
  });
  if (wholeStats.voxelCount === 0) {
    throw new Error("No finite CT voxels exist inside the lung mask.");
  }

  // Adult human total lung capacity is ~4–8 L; >12 L indicates leaked exterior room air (verified on LIDC/LCTSC CTs).
  const MAX_PLAUSIBLE_AUTO_LUNG_ML = 12000;
  if (autoSegmented && wholeStats.volumeMl > MAX_PLAUSIBLE_AUTO_LUNG_ML) {
    warnings.push(
      `Automatic lung mask volume (${wholeStats.volumeMl.toFixed(0)} mL) exceeds 12 L and may include exterior room air; review the mask overlay or supply an anatomical lung mask.`
    );
  }
  // Flag an implausibly small clinical auto-mask (<100 mL on full-size CT volumes) without breaking small synthetic or murine volumes.
  if (autoSegmented && thresholds.id === "clinical_gattinoni" && nVoxels >= 100000 && wholeStats.volumeMl < 100) {
    warnings.push(
      `Automatic lung mask volume (${wholeStats.volumeMl.toFixed(1)} mL) is unusually small for a clinical chest CT; review the mask overlay or supply an anatomical lung mask.`
    );
  }
  if (wholeStats.perc15Hu < -1000) {
    warnings.push(
      `Perc15 (${wholeStats.perc15Hu.toFixed(1)} HU) is below -1000 HU, yielding negative unadjusted PD15 (${wholeStats.pd15UnadjGL.toFixed(1)} g/L); check scanner air calibration.`
    );
  }
  if (wholeStats.nonFiniteVoxels > 0) {
    warnings.push(
      `Excluded ${wholeStats.nonFiniteVoxels} non-finite CT voxel(s) inside the lung mask from densitometry calculations.`
    );
  }

  const roiSummary = [
    {
      region: "Whole Lung",
      labelId: null,
      ...wholeStats,
      histogram: undefined,
    },
  ];
  delete roiSummary[0].histogram;

  if (trackPerRoi) {
    for (const lbl of sortedLabels) {
      const subStats = computeRegionDensitometry(data, roiIndexArrays.get(lbl), voxelVolumeMm3, thresholds, {
        includeHistogram: false,
      });
      delete subStats.histogram;
      roiSummary.push({
        region: `ROI ${lbl}`,
        labelId: lbl,
        ...subStats,
      });
    }
  }

  if (onProgress) onProgress(1.0);

  return {
    thresholds,
    roiSummary,
    histogram: wholeStats.histogram,
    maps: {
      aerationMap,
      airFractionMap,
      lungMask: lungMaskOut,
    },
    diagnostics: {
      dims,
      voxelVolumeMm3,
      autoSegmented,
      preliminaryThresholdMask: autoSegmented,
      axialAxis: segInfo ? segInfo.axialAxis : null,
      maxAbsCosZ: segInfo ? segInfo.maxAbsCosZ : null,
      isStronglyOblique: segInfo ? segInfo.isStronglyOblique : false,
      componentCount: segInfo ? segInfo.componentCount : null,
      keptComponents: segInfo ? segInfo.keptComponents : null,
      topComponents: segInfo ? segInfo.topComponents : null,
      exteriorFillVoxels: segInfo ? segInfo.exteriorFillVoxels : 0,
      maskVoxels: wholeCount,
      validVoxels: wholeStats.voxelCount,
      nonFiniteVoxels: wholeStats.nonFiniteVoxels,
      globalNonFiniteVoxels: cal.globalNonFinite,
      globalMinHu: cal.minFinite,
      globalMaxHu: cal.maxFinite,
      globalP01Hu: cal.globalP01Hu,
      belowNeg1000Voxels: wholeStats.belowNeg1000Count,
      abovePos100Voxels: wholeStats.abovePos100Count,
      roiLabels: sortedLabels,
    },
    warnings,
  };
}
