// Scientific wrapper for CBCT-to-Cephalogram synthesis (Kumar, Ludlow & Mol 2007; Siddon 1985).
// Pure ES module with zero DOM dependencies so it runs identically in Web Workers and Node tests.
import {
  buildCsv,
  buildEulerRotation3,
  buildProvenanceReport,
  computeFrankfortReorientation,
  encodeRgbaToPng,
  synthesizeCbctCephalogram,
} from "@neurodesk/dental-core";
import {
  APP,
  CITATIONS,
  DEMO_FRANKFORT_LANDMARKS_RAS,
  GEOMETRY_LABELS,
  LIMITS,
  MODE_LABELS,
  SettingsError,
  VIEW_LABELS,
  isVerifiedSkullPhantom,
  readSettings,
  validateFrankfortLandmarks,
} from "../config.js";

export { buildEulerRotation3, computeFrankfortReorientation, isVerifiedSkullPhantom };

export function getDemoFrankfortLandmarks() {
  return {
    porionRight: [...DEMO_FRANKFORT_LANDMARKS_RAS.porionRight],
    porionLeft: [...DEMO_FRANKFORT_LANDMARKS_RAS.porionLeft],
    orbitaleRight: [...DEMO_FRANKFORT_LANDMARKS_RAS.orbitaleRight],
    orbitaleLeft: [...DEMO_FRANKFORT_LANDMARKS_RAS.orbitaleLeft],
  };
}

/**
 * Compute Frankfort Horizontal reorientation Euler angles from bilateral Porion
 * and Orbitale RAS landmarks, validating that the angles lie within [-45, +45] deg.
 */
export function computeFrankfortAngles(landmarks) {
  const valid = validateFrankfortLandmarks(landmarks);
  const angles = computeFrankfortReorientation(valid);
  for (const [key, field] of [
    ["yawDeg", "yawDeg"],
    ["pitchDeg", "pitchDeg"],
    ["rollDeg", "rollDeg"],
  ]) {
    const val = angles[key];
    if (!Number.isFinite(val) || Math.abs(val) > LIMITS[field].max) {
      throw new SettingsError(
        field,
        `Frankfort reorientation requires ${key} = ${val.toFixed(1)}°, exceeding ±${LIMITS[field].max}°.`,
      );
    }
  }
  return angles;
}

function summarizeDynamicRange(rawIntegral, windowRange) {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let nonZeroCount = 0;
  const n = rawIntegral.length;
  for (let i = 0; i < n; i++) {
    const v = rawIntegral[i];
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    if (v > 1e-6) nonZeroCount += 1;
  }
  return {
    min: Number((Number.isFinite(min) ? min : 0).toFixed(4)),
    max: Number((Number.isFinite(max) ? max : 0).toFixed(4)),
    mean: Number((n > 0 ? sum / n : 0).toFixed(4)),
    nonZeroFraction: Number((n > 0 ? nonZeroCount / n : 0).toFixed(4)),
    windowMin: windowRange.min,
    windowMax: windowRange.max,
  };
}

function buildScaleBarSpec(midplaneMmPerPx, magnificationFactor, geometry) {
  const bar50MmPx = Number((50 / midplaneMmPerPx).toFixed(2));
  const bar10MmPx = Number((10 / midplaneMmPerPx).toFixed(2));
  const calibrationNote =
    geometry === "perspective"
      ? `Calibrated at patient midsagittal plane (${magnificationFactor.toFixed(4)}× midplane magnification; structures away from midsagittal plane vary with source-object distance).`
      : "Calibrated at patient midsagittal plane (1.0000× distortion-free orthogonal parallel-ray projection).";
  return {
    lengthMm: 50,
    tickIntervalMm: 10,
    bar50MmPx,
    bar10MmPx,
    referencePlane: "patient midsagittal plane",
    label: "50 mm (10 mm ticks) · patient midsagittal plane",
    calibrationNote,
  };
}

/**
 * Validate inputs and synthesize a calibrated CBCT cephalogram DRR.
 */
export function synthesizeCephFromVolume(volume, rawOptions = {}) {
  if (
    !volume ||
    !volume.data ||
    !Array.isArray(volume.dims) ||
    volume.dims.length !== 3 ||
    !volume.affine ||
    !volume.invAffine
  ) {
    throw new Error("A valid 3D NIfTI-1 CBCT volume is required for cephalogram synthesis.");
  }

  const settings = readSettings(rawOptions);
  let yawDeg = settings.yawDeg;
  let pitchDeg = settings.pitchDeg;
  let rollDeg = settings.rollDeg;
  let frankfortApplied = false;

  if (settings.levelToFrankfort && settings.frankfortLandmarks) {
    const fh = computeFrankfortAngles(settings.frankfortLandmarks);
    yawDeg = fh.yawDeg;
    pitchDeg = fh.pitchDeg;
    rollDeg = fh.rollDeg;
    frankfortApplied = true;
  }

  // The pinned skull holds bone counts per 1,000 source voxels. With a zero
  // baseline the projector integrates the fractional occupancy directly.
  const boneFraction = rawOptions.boneFraction === true;
  const drr = synthesizeCbctCephalogram(volume, {
    airBaselineHu: boneFraction ? 0 : -1000,
    view: settings.view,
    geometry: settings.geometry,
    mode: settings.mode,
    sourceToMidplaneMm: settings.sourceToMidplaneMm,
    midplaneToDetectorMm: settings.midplaneToDetectorMm,
    yawDeg,
    pitchDeg,
    rollDeg,
    detectorMmPerPx: settings.detectorMmPerPx,
    gamma: settings.gamma,
    invertPolarity: settings.invertPolarity,
    slabOverlapMm: settings.slabOverlapMm,
  });

  const dynamicRange = summarizeDynamicRange(drr.rawIntegral, drr.windowRange);
  const scaleBar = buildScaleBarSpec(
    drr.midplaneMmPerPx,
    drr.magnificationFactor,
    drr.geometry,
  );

  return {
    ...drr,
    boneFraction,
    viewLabel: VIEW_LABELS[drr.view] || drr.view,
    geometryLabel: GEOMETRY_LABELS[drr.geometry] || drr.geometry,
    modeLabel: MODE_LABELS[drr.mode] || drr.mode,
    slabOverlapMm: settings.slabOverlapMm,
    frankfortApplied,
    dynamicRange,
    scaleBar,
    volumeInfo: {
      dims: [...volume.dims],
      spacingMm: Array.isArray(volume.spacing)
        ? volume.spacing.map((s) => Number(s.toFixed(4)))
        : [1, 1, 1],
      affineSource: volume.affineSource || "unknown",
    },
  };
}

/**
 * Pure-JS headless annotated PNG renderer (used in Node tests or when Canvas 2D is unavailable).
 * Burns a calibrated 50 mm (10 mm ticks) midsagittal scale bar into the bottom margin of the DRR.
 */
export function renderAnnotatedCephPngHeadless(synthesis) {
  const { width, height, rgba, scaleBar, invertPolarity } = synthesis;
  const out = new Uint8ClampedArray(rgba);
  const fg = invertPolarity ? [20, 20, 20, 255] : [245, 245, 245, 255];
  const bg = invertPolarity ? [240, 240, 240, 220] : [16, 20, 26, 220];

  const barPx = Math.min(Math.round(scaleBar.bar50MmPx), Math.max(20, width - 24));
  const x0 = 12;
  const y0 = Math.max(12, height - 16);
  const x1 = Math.min(width - 4, x0 + barPx);

  const put = (x, y, col) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const o = (y * width + x) * 4;
    out[o] = col[0];
    out[o + 1] = col[1];
    out[o + 2] = col[2];
    out[o + 3] = col[3];
  };

  for (let y = Math.max(0, y0 - 8); y <= Math.min(height - 1, y0 + 6); y++) {
    for (let x = Math.max(0, x0 - 4); x <= Math.min(width - 1, x1 + 4); x++) {
      put(x, y, bg);
    }
  }
  for (let x = x0; x <= x1; x++) {
    put(x, y0, fg);
    put(x, y0 + 1, fg);
  }
  const tickStep = scaleBar.bar10MmPx;
  for (let mm = 0; mm <= 50; mm += 10) {
    const tx = Math.round(x0 + (mm / 10) * tickStep);
    if (tx > x1 + 1) break;
    const hTick = mm === 0 || mm === 50 ? 6 : 4;
    for (let dy = -hTick; dy <= 2; dy++) {
      put(tx, y0 + dy, fg);
    }
  }

  return encodeRgbaToPng(out, width, height);
}

/**
 * Build the structured JSON report with projection geometry, magnification factor,
 * detector & midsagittal mm/px, Euler angles, provenance, and scientific citations.
 */
export function buildCephReportJson(
  synthesis,
  { inputName = "", inputSha256 = "", isVerifiedPhantom = false, warnings = [] } = {},
) {
  const base = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName,
    imageWidth: synthesis.width,
    imageHeight: synthesis.height,
    calibration: {
      kind: "cbct-drr-midsagittal",
      plane: synthesis.scaleBar.referencePlane,
      detectorMmPerPx: synthesis.detectorMmPerPx,
      midplaneMmPerPx: synthesis.midplaneMmPerPx,
      pixelsPerMm: Number((1 / synthesis.midplaneMmPerPx).toFixed(6)),
      magnificationFactor: synthesis.magnificationFactor,
    },
    parameters: {
      view: synthesis.view,
      geometry: synthesis.geometry,
      mode: synthesis.mode,
      sourceToMidplaneMm: synthesis.sourceToMidplaneMm,
      midplaneToDetectorMm: synthesis.midplaneToDetectorMm,
      reorientationDeg: synthesis.reorientationDeg,
      detectorMmPerPx: synthesis.detectorMmPerPx,
      gamma: synthesis.gamma,
      invertPolarity: synthesis.invertPolarity,
      slabOverlapMm: synthesis.slabOverlapMm,
      frankfortApplied: synthesis.frankfortApplied,
    },
    landmarks: isVerifiedPhantom
      ? {
          origin: "verified-synthetic-skull-phantom",
          frankfortRasMm: getDemoFrankfortLandmarks(),
        }
      : { origin: "user-or-manual-euler" },
    results: {
      width: synthesis.width,
      height: synthesis.height,
      view: synthesis.view,
      viewLabel: synthesis.viewLabel,
      geometry: synthesis.geometry,
      mode: synthesis.mode,
      detectorMmPerPx: synthesis.detectorMmPerPx,
      midplaneMmPerPx: synthesis.midplaneMmPerPx,
      magnificationFactor: synthesis.magnificationFactor,
      sourceToMidplaneMm: synthesis.sourceToMidplaneMm,
      midplaneToDetectorMm: synthesis.midplaneToDetectorMm,
      reorientationDeg: synthesis.reorientationDeg,
      orientationLabels: synthesis.orientationLabels,
      slabRangeMm: synthesis.slabRangeMm,
      dynamicRange: synthesis.dynamicRange,
      scaleBar: synthesis.scaleBar,
      volumeDims: synthesis.volumeInfo.dims,
      volumeSpacingMm: synthesis.volumeInfo.spacingMm,
      affineSource: synthesis.volumeInfo.affineSource,
      isVerifiedPhantom,
    },
    warnings,
  });

  return {
    ...base,
    input: {
      ...base.input,
      sha256: inputSha256,
      ...(synthesis.boneFraction ? {
        source: "https://doi.org/10.5281/zenodo.6108435",
        quantity: "bone fraction per mille",
        coverage: "Ex vivo skull without mandible",
      } : {}),
      dims: synthesis.volumeInfo.dims,
      spacingMm: synthesis.volumeInfo.spacingMm,
      affineSource: synthesis.volumeInfo.affineSource,
    },
    citations: CITATIONS,
  };
}

/**
 * Build the tabular geometry & calibration CSV summary.
 */
export function buildCephMetricsCsv(synthesis, { inputName = "" } = {}) {
  const headers = ["metric", "value", "unit", "notes"];
  const quantity = synthesis.boneFraction ? "bone fraction" : "attenuation";
  const rows = [
    ["input_file", inputName, "", "Source 3D CBCT volume"],
    ["view", synthesis.view, "", synthesis.viewLabel],
    ["geometry", synthesis.geometry, "", synthesis.geometryLabel],
    ["projection_mode", synthesis.mode, "", synthesis.modeLabel],
    ["output_width", synthesis.width, "px", "Synthesized DRR width"],
    ["output_height", synthesis.height, "px", "Synthesized DRR height"],
    ["detector_mm_per_px", synthesis.detectorMmPerPx, "mm/px", "Detector plane pixel pitch"],
    [
      "midplane_mm_per_px",
      synthesis.midplaneMmPerPx,
      "mm/px",
      "Calibrated pixel pitch at patient midsagittal plane",
    ],
    [
      "midplane_px_per_mm",
      Number((1 / synthesis.midplaneMmPerPx).toFixed(6)),
      "px/mm",
      "Calibration factor for downstream 2D cephalometry apps",
    ],
    [
      "magnification_factor",
      synthesis.magnificationFactor,
      "x",
      synthesis.geometry === "perspective"
        ? "(sourceToMidplaneMm + midplaneToDetectorMm) / sourceToMidplaneMm"
        : "Parallel-ray orthogonal (distortion-free)",
    ],
    [
      "source_to_midplane_mm",
      synthesis.sourceToMidplaneMm ?? "",
      "mm",
      synthesis.geometry === "perspective" ? "Cone-beam source to midsagittal plane" : "N/A (orthogonal)",
    ],
    [
      "midplane_to_detector_mm",
      synthesis.midplaneToDetectorMm ?? "",
      "mm",
      synthesis.geometry === "perspective" ? "Midsagittal plane to detector" : "N/A (orthogonal)",
    ],
    ["reorientation_yaw_deg", synthesis.reorientationDeg.yaw, "deg", "Around RAS +Z (Superior)"],
    ["reorientation_pitch_deg", synthesis.reorientationDeg.pitch, "deg", "Around RAS +X (Right)"],
    ["reorientation_roll_deg", synthesis.reorientationDeg.roll, "deg", "Around RAS +Y (Anterior)"],
    ["gamma", synthesis.gamma, "", "Display gamma exponent"],
    ["invert_polarity", synthesis.invertPolarity ? "true" : "false", "", "Radiographic polarity inversion"],
    ["slab_overlap_mm", synthesis.slabOverlapMm, "mm", "Half-skull midsagittal slab overlap"],
    ["scale_bar_50mm_px", synthesis.scaleBar.bar50MmPx, "px", synthesis.scaleBar.label],
    ["scale_bar_10mm_px", synthesis.scaleBar.bar10MmPx, "px", "10 mm subdivision at midsagittal plane"],
    ["orientation_left", synthesis.orientationLabels.left, "", "Image left anatomical label"],
    ["orientation_right", synthesis.orientationLabels.right, "", "Image right anatomical label"],
    ["orientation_top", synthesis.orientationLabels.top, "", "Image top anatomical label"],
    ["orientation_bottom", synthesis.orientationLabels.bottom, "", "Image bottom anatomical label"],
    ["dynamic_range_min", synthesis.dynamicRange.min, quantity, "Minimum raw integral"],
    ["dynamic_range_max", synthesis.dynamicRange.max, quantity, "Maximum raw integral"],
    ["window_min", synthesis.dynamicRange.windowMin, quantity, "Display window lower percentile"],
    ["window_max", synthesis.dynamicRange.windowMax, quantity, "Display window upper percentile"],
    ["volume_dims", synthesis.volumeInfo.dims.join("x"), "voxels", "Input CBCT dimensions"],
    [
      "volume_spacing_mm",
      synthesis.volumeInfo.spacingMm.join("x"),
      "mm",
      `Affine source: ${synthesis.volumeInfo.affineSource}`,
    ],
  ];
  return buildCsv(headers, rows);
}
