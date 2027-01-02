// Pure deterministic bitewing interproximal contact overlap & crown-span quantification.
// Runs identically in Node tests and in the browser Web Worker (no DOM dependencies).
import {
  dot2d,
  intervalOverlap,
  isCalibrated,
  midpoint2d,
  pxToMm,
  resolveCalibration as sharedResolveCalibration,
  sampleGrayBilinear,
  sub2d,
  uncalibrated,
  unit2d,
} from "@neurodesk/dental-core";
import { DEFAULTS, DISCLAIMER, formatPairLabel } from "../config.js";

const EPS = 1e-6;

// App-defined heuristic QC bands (not published clinical guidelines or retake directives).
export const OVERLAP_THRESHOLDS = Object.freeze({
  minCrownSpanPx: 2,
  minimalPct: 5,
  severePct: 15,
  minimalMm: 0.5,
  radiopacityBoostMin: 1.15,
});

export function resolveCalibration({
  calibrationMode = DEFAULTS.calibrationMode,
  pixelsPerMm = DEFAULTS.pixelsPerMm,
  knownMm = DEFAULTS.knownMm,
  ruler = null,
  rulerPlaced = true,
  dicomCalibration = null,
} = {}) {
  if (calibrationMode === "ruler" && rulerPlaced && (!ruler?.p1 || !ruler?.p2)) {
    throw new Error("Place both endpoints of the calibration bar before quantifying with ruler calibration.");
  }
  const isRulerMode = calibrationMode === "ruler";
  const result = sharedResolveCalibration({
    calibrationMode,
    pixelsPerMm,
    rulerP1: isRulerMode ? ruler?.p1 : null,
    rulerP2: isRulerMode ? ruler?.p2 : null,
    knownMm: isRulerMode ? knownMm : 0,
    rulerPlaced,
    dicomCalibration,
    manualFirst: true,
    preserveAnisotropic: false,
    rulerKind: "ruler",
    rulerPlane: "object plane",
    rulerLabel: "Two-point calibration bar",
    manualPlane: "image plane",
    manualNote: `Manual scale (${pixelsPerMm} px/mm)`,
    rulerUnplacedNote:
      "Calibration bar endpoints (CAL 1, CAL 2) remain at default template positions; place both endpoints on a known reference object to calibrate millimetres.",
    uncalibratedNote:
      calibrationMode === "none"
        ? "Uncalibrated mode selected; measurements reported in pixels."
        : "No spatial calibration set; measurements reported in pixels.",
  });
  if (result.kind === "none" && calibrationMode === "auto" && dicomCalibration?.anisotropic) {
    return dicomCalibration;
  }
  return result;
}

export function gradeOverlap({ overlapPx, overlapMm = null, normalizedByMinPct = 0, spanAPx, spanBPx }) {
  if (
    (spanAPx !== undefined && (!Number.isFinite(spanAPx) || spanAPx < OVERLAP_THRESHOLDS.minCrownSpanPx)) ||
    (spanBPx !== undefined && (!Number.isFinite(spanBPx) || spanBPx < OVERLAP_THRESHOLDS.minCrownSpanPx))
  ) {
    return {
      grade: "invalid",
      label: "Invalid",
      qcNote: `Collapsed crown span (<${OVERLAP_THRESHOLDS.minCrownSpanPx} px projected width) — place distinct proximal endpoints for both teeth.`,
    };
  }
  if (!Number.isFinite(overlapPx) || overlapPx <= EPS) {
    return {
      grade: "open",
      label: "Open",
      qcNote: "Open contact — projected proximal surfaces do not overlap.",
    };
  }
  if (normalizedByMinPct > OVERLAP_THRESHOLDS.severePct) {
    return {
      grade: "severe",
      label: "Severe",
      qcNote:
        "Severe overlap (app-defined heuristic QC band: >15%) — substantial projected proximal overlap flagged for horizontal-angulation QC review.",
    };
  }
  if (
    normalizedByMinPct < OVERLAP_THRESHOLDS.minimalPct ||
    (overlapMm !== null && Number.isFinite(overlapMm) && overlapMm < OVERLAP_THRESHOLDS.minimalMm)
  ) {
    return {
      grade: "minimal",
      label: "Minimal",
      qcNote: "Minimal overlap (app-defined heuristic QC band: <5% or <0.5 mm) — minor projected horizontal overlap.",
    };
  }
  return {
    grade: "moderate",
    label: "Moderate",
    qcNote: "Moderate overlap (app-defined heuristic QC band: 5–15%) — partial projected proximal overlap.",
  };
}

export function computeContactAxis(contact, axisMode = DEFAULTS.axisMode) {
  const midA = midpoint2d(contact.aLeft, contact.aRight);
  const midB = midpoint2d(contact.bLeft, contact.bRight);
  const midAll = midpoint2d(midA, midB);

  if (axisMode === "horizontal") {
    return {
      origin: { x: 0, y: midAll.y },
      axis: { x: 1, y: 0 },
      normal: { x: 0, y: 1 },
      midA,
      midB,
      midAll,
      angleDeg: 0,
    };
  }

  let axis =
    unit2d(sub2d(midB, midA)) ||
    unit2d(sub2d(contact.aRight, contact.aLeft)) ||
    unit2d(sub2d(contact.bRight, contact.bLeft)) ||
    { x: 1, y: 0 };

  if (axis.x < 0 || (Math.abs(axis.x) <= EPS && axis.y < 0)) {
    axis = { x: -axis.x, y: -axis.y };
  }

  const normal = { x: -axis.y, y: axis.x };
  const angleDeg = (Math.atan2(axis.y, axis.x) * 180) / Math.PI;
  return {
    origin: midA,
    axis,
    normal,
    midA,
    midB,
    midAll,
    angleDeg,
  };
}

function pointOnFrame(frame, t, s = 0) {
  return {
    x: frame.origin.x + frame.axis.x * t + frame.normal.x * s,
    y: frame.origin.y + frame.axis.y * t + frame.normal.y * s,
  };
}

export function sampleBandIntensity(gray, width, height, frame, tStart, tEnd, bandHalfPx = 12) {
  if (!gray || !width || !height || !Number.isFinite(tStart) || !Number.isFinite(tEnd)) {
    return { mean: null, count: 0 };
  }
  const lo = Math.min(tStart, tEnd);
  const hi = Math.max(tStart, tEnd);
  const length = hi - lo;
  if (length <= EPS) {
    return { mean: null, count: 0 };
  }

  const tSteps = Math.max(1, Math.round(length));
  const sMax = Math.max(1, Math.round(bandHalfPx));
  const sStep = sMax >= 6 ? 2 : 1;

  let sum = 0;
  let count = 0;
  for (let i = 0; i <= tSteps; i++) {
    const t = tSteps === 1 ? 0.5 * (lo + hi) : lo + (length * i) / tSteps;
    for (let s = -sMax; s <= sMax; s += sStep) {
      const pt = pointOnFrame(frame, t, s);
      const val = sampleGrayBilinear(gray, width, height, pt.x, pt.y);
      if (val !== null) {
        sum += val;
        count++;
      }
    }
  }
  return {
    mean: count > 0 ? sum / count : null,
    count,
  };
}

export function analyzeContact(
  contact,
  {
    gray = null,
    width = 0,
    height = 0,
    calibration = uncalibrated(),
    axisMode = DEFAULTS.axisMode,
    notation = DEFAULTS.notation,
    bandHalfPx = DEFAULTS.bandHalfPx,
  } = {},
) {
  const frame = computeContactAxis(contact, axisMode);
  const tALeft = dot2d(sub2d(contact.aLeft, frame.origin), frame.axis);
  const tARight = dot2d(sub2d(contact.aRight, frame.origin), frame.axis);
  const tBLeft = dot2d(sub2d(contact.bLeft, frame.origin), frame.axis);
  const tBRight = dot2d(sub2d(contact.bRight, frame.origin), frame.axis);

  const loA = Math.min(tALeft, tARight);
  const hiA = Math.max(tALeft, tARight);
  const loB = Math.min(tBLeft, tBRight);
  const hiB = Math.max(tBLeft, tBRight);

  const iv = intervalOverlap(tALeft, tARight, tBLeft, tBRight);
  const spanAPx = iv.spanA;
  const spanBPx = iv.spanB;
  const invalidSpan =
    !Number.isFinite(spanAPx) ||
    !Number.isFinite(spanBPx) ||
    spanAPx < OVERLAP_THRESHOLDS.minCrownSpanPx ||
    spanBPx < OVERLAP_THRESHOLDS.minCrownSpanPx;

  const overlapPx = invalidSpan ? 0 : iv.overlap;
  const gapPx = invalidSpan ? 0 : iv.gap;
  const normalizedByMinPct = invalidSpan ? 0 : iv.normalizedByMin * 100;
  const normalizedByMeanPct = invalidSpan ? 0 : iv.normalizedByMean * 100;

  const calibrated = isCalibrated(calibration);
  const spanAMm = calibrated ? pxToMm(spanAPx, calibration) : null;
  const spanBMm = calibrated ? pxToMm(spanBPx, calibration) : null;
  const overlapMm = !invalidSpan && calibrated ? pxToMm(overlapPx, calibration) : null;
  const gapMm = !invalidSpan && calibrated ? pxToMm(gapPx, calibration) : null;

  const effectiveBandHalf = Math.min(
    bandHalfPx,
    Math.max(2, Math.round(0.25 * Math.min(spanAPx || bandHalfPx * 4, spanBPx || bandHalfPx * 4))),
  );

  // Sample mean radiopacity in the overlap band vs. non-overlapping single-crown bands.
  let meanOverlapIntensity = null;
  let overlapSampleCount = 0;
  let meanSingleCrownIntensity = null;
  let singleCrownSampleCount = 0;
  let meanGapIntensity = null;

  if (!invalidSpan && gray && width > 0 && height > 0) {
    const singleIntervals = [];
    if (overlapPx > EPS && iv.start !== null && iv.end !== null) {
      const ovSample = sampleBandIntensity(gray, width, height, frame, iv.start, iv.end, effectiveBandHalf);
      meanOverlapIntensity = ovSample.mean;
      overlapSampleCount = ovSample.count;

      const margin = Math.min(2, Math.max(0, 0.05 * Math.min(spanAPx, spanBPx)));
      if (iv.start - loA > 2 + margin) singleIntervals.push([loA + margin, iv.start - margin]);
      if (hiA - iv.end > 2 + margin) singleIntervals.push([iv.end + margin, hiA - margin]);
      if (iv.start - loB > 2 + margin) singleIntervals.push([loB + margin, iv.start - margin]);
      if (hiB - iv.end > 2 + margin) singleIntervals.push([iv.end + margin, hiB - margin]);
    } else {
      const marginA = Math.min(2, Math.max(0, 0.05 * spanAPx));
      const marginB = Math.min(2, Math.max(0, 0.05 * spanBPx));
      if (hiA - loA > 2 * marginA) singleIntervals.push([loA + marginA, hiA - marginA]);
      if (hiB - loB > 2 * marginB) singleIntervals.push([loB + marginB, hiB - marginB]);

      if (gapPx > EPS) {
        const gapStart = Math.min(hiA, hiB);
        const gapEnd = Math.max(loA, loB);
        meanGapIntensity = sampleBandIntensity(gray, width, height, frame, gapStart, gapEnd, effectiveBandHalf).mean;
      }
    }

    let singleSum = 0;
    let singleCount = 0;
    for (const [s0, s1] of singleIntervals) {
      const sample = sampleBandIntensity(gray, width, height, frame, s0, s1, effectiveBandHalf);
      if (sample.mean !== null && sample.count > 0) {
        singleSum += sample.mean * sample.count;
        singleCount += sample.count;
      }
    }
    if (singleCount > 0) {
      meanSingleCrownIntensity = singleSum / singleCount;
      singleCrownSampleCount = singleCount;
    }
  }

  const intensityBoostRatio =
    !invalidSpan &&
    meanOverlapIntensity !== null &&
    meanSingleCrownIntensity !== null &&
    meanSingleCrownIntensity > EPS
      ? meanOverlapIntensity / meanSingleCrownIntensity
      : null;

  const radiopacityConfirmed = Boolean(
    !invalidSpan &&
      overlapPx > EPS &&
      intensityBoostRatio !== null &&
      intensityBoostRatio >= OVERLAP_THRESHOLDS.radiopacityBoostMin,
  );

  const classification = gradeOverlap({
    overlapPx,
    overlapMm,
    normalizedByMinPct,
    spanAPx,
    spanBPx,
  });

  const overlapPolygon =
    !invalidSpan && overlapPx > EPS && iv.start !== null && iv.end !== null
      ? [
          pointOnFrame(frame, iv.start, -effectiveBandHalf),
          pointOnFrame(frame, iv.end, -effectiveBandHalf),
          pointOnFrame(frame, iv.end, effectiveBandHalf),
          pointOnFrame(frame, iv.start, effectiveBandHalf),
        ]
      : null;

  const gapStart = Math.min(hiA, hiB);
  const gapEnd = Math.max(loA, loB);
  const gapSegment =
    !invalidSpan && gapPx > EPS
      ? {
          a: pointOnFrame(frame, gapStart, 0),
          b: pointOnFrame(frame, gapEnd, 0),
        }
      : null;

  const labelT =
    !invalidSpan && overlapPx > EPS && iv.start !== null && iv.end !== null
      ? 0.5 * (iv.start + iv.end)
      : 0.5 * (gapStart + gapEnd);
  const labelPoint = pointOnFrame(frame, labelT, -(effectiveBandHalf + 12));

  return {
    id: contact.id,
    toothAFdi: contact.toothAFdi,
    toothBFdi: contact.toothBFdi,
    arch: contact.arch || "lower",
    pairLabelFdi: formatPairLabel(contact.toothAFdi, contact.toothBFdi, "fdi"),
    pairLabel: formatPairLabel(contact.toothAFdi, contact.toothBFdi, notation),
    axisMode,
    axisAngleDeg: frame.angleDeg,
    spanAPx,
    spanBPx,
    spanAMm,
    spanBMm,
    overlapPx,
    overlapMm,
    gapPx,
    gapMm,
    normalizedByMinPct,
    normalizedByMeanPct,
    grade: classification.grade,
    gradeLabel: classification.label,
    qcNote: classification.qcNote,
    meanOverlapIntensity,
    overlapSampleCount,
    meanSingleCrownIntensity,
    singleCrownSampleCount,
    meanGapIntensity,
    intensityBoostRatio,
    radiopacityConfirmed,
    geometry: {
      frame,
      effectiveBandHalf,
      toothASegment: { a: pointOnFrame(frame, loA, 0), b: pointOnFrame(frame, hiA, 0) },
      toothBSegment: { a: pointOnFrame(frame, loB, 0), b: pointOnFrame(frame, hiB, 0) },
      overlapPolygon,
      gapSegment,
      labelPoint,
    },
  };
}

export function analyzeBitewingOverlap({
  gray,
  width,
  height,
  contacts,
  calibration = uncalibrated(),
  settings = DEFAULTS,
  onProgress = null,
}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error("Invalid bitewing image dimensions.");
  }
  if (!Array.isArray(contacts) || contacts.length === 0) {
    throw new Error("Define at least one interproximal contact pair before quantifying overlap.");
  }

  const axisMode = settings.axisMode ?? DEFAULTS.axisMode;
  const notation = settings.notation ?? DEFAULTS.notation;
  const bandHalfPx = settings.bandHalfPx ?? DEFAULTS.bandHalfPx;

  onProgress?.(0.1, "Evaluating interproximal contact spans…");

  const results = [];
  for (let i = 0; i < contacts.length; i++) {
    const c = contacts[i];
    const item = analyzeContact(c, {
      gray,
      width,
      height,
      calibration,
      axisMode,
      notation,
      bandHalfPx,
    });
    results.push(item);
    const pct = 0.15 + ((i + 1) / contacts.length) * 0.75;
    onProgress?.(pct, `Analyzed contact ${item.pairLabel} (${item.gradeLabel})…`);
  }

  let openCount = 0;
  let minimalCount = 0;
  let moderateCount = 0;
  let severeCount = 0;
  let invalidCount = 0;
  let maxOverlapPx = 0;
  let maxOverlapMm = null;
  let maxNormalizedByMinPct = 0;

  for (const r of results) {
    if (r.grade === "invalid") {
      invalidCount++;
      continue;
    }
    if (r.grade === "open") openCount++;
    else if (r.grade === "minimal") minimalCount++;
    else if (r.grade === "moderate") moderateCount++;
    else if (r.grade === "severe") severeCount++;

    if (r.overlapPx > maxOverlapPx) maxOverlapPx = r.overlapPx;
    if (r.overlapMm !== null && (maxOverlapMm === null || r.overlapMm > maxOverlapMm)) {
      maxOverlapMm = r.overlapMm;
    }
    if (r.normalizedByMinPct > maxNormalizedByMinPct) {
      maxNormalizedByMinPct = r.normalizedByMinPct;
    }
  }

  let overallGrade = "open";
  if (severeCount > 0) overallGrade = "severe";
  else if (moderateCount > 0) overallGrade = "moderate";
  else if (minimalCount > 0) overallGrade = "minimal";
  else if (invalidCount > 0) overallGrade = "invalid";

  onProgress?.(1.0, "Contact overlap quantification complete");

  return {
    width,
    height,
    calibrated: isCalibrated(calibration),
    calibration,
    axisMode,
    notation,
    bandHalfPx,
    contacts: results,
    summary: {
      contactCount: results.length,
      openCount,
      minimalCount,
      moderateCount,
      severeCount,
      invalidCount,
      maxOverlapPx,
      maxOverlapMm,
      maxNormalizedByMinPct,
      overallGrade,
      severeOverlapFlag: severeCount > 0,
    },
    disclaimer: DISCLAIMER,
  };
}
