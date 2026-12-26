// Pure, DOM-independent scientific calibration, geometry, overlay, and artifact engine
// for Dental Film Ruler.
import {
  angle3PointsDeg,
  baseStem,
  buildMetricsCsv,
  buildProvenanceReport,
  calibrationFromDicomMeta,
  calibrationFromPixelsPerMm,
  calibrationFromRuler,
  dist2d,
  formatLength,
  generateFilmRulerPhantom,
  isCalibrated,
  polylineLength,
  pxToMm,
  uncalibrated,
} from "@neurodesk/dental-core";
import { APP, DISCLAIMER, REFERENCE_PLANES, SettingsError } from "./config.js";

export const SYNTHETIC_PHANTOM_NAME = "synthetic-calibration-film.png";
export const MAX_EXTRA_POINTS = 9;

// Ground-truth coordinates from the deterministic synthetic phantom generator.
const PHANTOM_TRUTH = generateFilmRulerPhantom().truth;

export function isSyntheticCalibrationFilm(name, width, height) {
  return String(name || "").toLowerCase() === SYNTHETIC_PHANTOM_NAME && width === 512 && height === 512;
}

export function defaultLandmarksForImage(width, height, { synthetic = false } = {}) {
  if (synthetic) {
    return {
      REF_1: { x: PHANTOM_TRUTH.ruler.p1.x, y: PHANTOM_TRUTH.ruler.p1.y },
      REF_2: { x: PHANTOM_TRUTH.ruler.p2.x, y: PHANTOM_TRUTH.ruler.p2.y },
      P1: { x: PHANTOM_TRUTH.fiducials.A.x, y: PHANTOM_TRUTH.fiducials.A.y },
      P2: { x: PHANTOM_TRUTH.fiducials.B.x, y: PHANTOM_TRUTH.fiducials.B.y },
      P3: { x: PHANTOM_TRUTH.fiducials.C.x, y: PHANTOM_TRUTH.fiducials.C.y },
    };
  }
  const w = Math.max(16, Number(width) || 512);
  const h = Math.max(16, Number(height) || 512);
  return {
    REF_1: null,
    REF_2: null,
    P1: { x: Math.round(w * 0.28), y: Math.round(h * 0.4) },
    P2: { x: Math.round(w * 0.58), y: Math.round(h * 0.4) },
    P3: { x: Math.round(w * 0.58), y: Math.round(h * 0.72) },
  };
}

export function nextExtraPointPosition(chain, width, height) {
  const last = chain[chain.length - 1] || { x: width * 0.5, y: height * 0.5 };
  const stepX = Math.max(12, Math.round(width * 0.08));
  const stepY = Math.max(12, Math.round(height * 0.06));
  const dx = last.x + stepX < width - 16 ? stepX : -stepX;
  const dy = last.y + stepY < height - 16 ? stepY : -stepY;
  return {
    x: Math.max(8, Math.min(width - 8, last.x + dx)),
    y: Math.max(8, Math.min(height - 8, last.y + dy)),
  };
}

function withMagnificationAdjustment(base, magnificationFactor) {
  const mag = Number(magnificationFactor);
  if (!Number.isFinite(mag) || mag < 1.0 || mag > 2.0) {
    throw new SettingsError("magnificationFactor", "Magnification factor must be between 1.0 and 2.0.");
  }
  if (!isCalibrated(base) || Math.abs(mag - 1.0) <= 1e-9) {
    return base;
  }
  const rawPixelsPerMm = base.rawPixelsPerMm ?? base.pixelsPerMm;
  const effectivePxPerMm = rawPixelsPerMm * mag;
  return Object.freeze({
    ...base,
    rawPixelsPerMm,
    pixelsPerMm: effectivePxPerMm,
    mmPerPixel: 1 / effectivePxPerMm,
    magnificationFactor: mag,
    plane: "object plane (magnification-adjusted)",
    note: `${base.note} · magnification ×${mag.toFixed(2)}`,
  });
}

export function resolveCalibration({
  mode = "none",
  referenceMm = 10.0,
  referencePlane = "object",
  manualPixelsPerMm = 0,
  magnificationFactor = 1.0,
  ref1 = null,
  ref2 = null,
  dicomMeta = null,
} = {}) {
  const mag = Number(magnificationFactor);
  if (!Number.isFinite(mag) || mag < 1.0 || mag > 2.0) {
    throw new SettingsError("magnificationFactor", "Magnification factor must be between 1.0 and 2.0.");
  }

  const plane = String(referencePlane ?? "object").trim();
  if (!REFERENCE_PLANES.includes(plane)) {
    throw new SettingsError(
      "referencePlane",
      `Unsupported reference plane "${plane}". Expected object or detector.`,
    );
  }

  if (mode === "none") {
    return uncalibrated("Uncalibrated mode; distances are reported in pixels only.");
  }

  if (mode === "ruler") {
    if (!ref1 || !ref2 || !Number.isFinite(ref1.x) || !Number.isFinite(ref1.y) || !Number.isFinite(ref2.x) || !Number.isFinite(ref2.y)) {
      throw new RangeError("Place both REF_1 and REF_2 calibration endpoints before measuring.");
    }
    const base = calibrationFromRuler(ref1, ref2, Number(referenceMm), {
      kind: "ruler",
      plane: plane === "detector" ? "detector plane" : "object plane",
      label: "Reference bar / sphere",
    });
    // Object-plane references (e.g. a ball bearing at the tooth plane) already undergo the same
    // projection magnification as the anatomy; apply magnificationFactor only on the detector plane.
    if (plane === "object") {
      return base;
    }
    return withMagnificationAdjustment(base, mag);
  }

  if (mode === "dicom") {
    const meta = dicomMeta || {};
    const hasPixelSpacing = Array.isArray(meta.pixelSpacing) && meta.pixelSpacing.length >= 2 && meta.pixelSpacing[0] > 0 && meta.pixelSpacing[1] > 0;
    const hasImagerSpacing = Array.isArray(meta.imagerPixelSpacing) && meta.imagerPixelSpacing.length >= 2 && meta.imagerPixelSpacing[0] > 0 && meta.imagerPixelSpacing[1] > 0;
    if (!hasPixelSpacing && !hasImagerSpacing) {
      throw new SettingsError(
        "calibrationMode",
        "No DICOM pixel spacing tags found in this image; use Reference bar/sphere, Manual scale, or Uncalibrated mode.",
      );
    }
    // DICOM PixelSpacing (0028,0030) is defined at the patient/object plane; never apply
    // magnificationFactor on top of it (effective factor = 1.0). Apply magnificationFactor
    // only when ImagerPixelSpacing is used without PixelSpacing.
    if (hasPixelSpacing) {
      return calibrationFromDicomMeta({
        ...meta,
        magnificationFactor: 1.0,
      });
    }
    return calibrationFromDicomMeta({
      ...meta,
      magnificationFactor: mag,
    });
  }

  if (mode === "manual") {
    const scale = Number(manualPixelsPerMm);
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new SettingsError(
        "manualPixelsPerMm",
        "Enter a positive manual scale (px/mm) when using Manual calibration.",
      );
    }
    const base = calibrationFromPixelsPerMm(scale, {
      plane: "image plane",
      note: `Manual scale ${scale.toFixed(3)} px/mm`,
    });
    return withMagnificationAdjustment(base, mag);
  }

  throw new SettingsError("calibrationMode", `Unsupported calibration mode "${mode}".`);
}

function makeLinearMetric(id, label, group, px, calibration) {
  const calibrated = isCalibrated(calibration);
  const mm = calibrated ? pxToMm(px, calibration) : null;
  return {
    id,
    label,
    group,
    px,
    mm,
    value: calibrated ? mm : px,
    valuePx: px,
    unit: calibrated ? "mm" : "px",
    status: calibrated ? "calibrated" : "uncalibrated-px",
  };
}

function makeAngleMetric(id, label, deg) {
  return {
    id,
    label,
    group: "Angles",
    deg,
    value: deg,
    valuePx: null,
    unit: "deg",
    status: deg !== null ? "measured" : "degenerate",
  };
}

export function measureFilmRuler({
  landmarks,
  extraPoints = [],
  calibration,
  magnificationFactor = 1.0,
} = {}) {
  const { REF_1, REF_2, P1, P2, P3 } = landmarks || {};
  if (!P1 || !P2 || !P3) {
    throw new RangeError("Measurement points P1, P2, and P3 are required.");
  }

  const calibrated = isCalibrated(calibration);
  const refLengthPx = REF_1 && REF_2 ? dist2d(REF_1, REF_2) : null;
  const refLengthMm = refLengthPx !== null && calibrated ? pxToMm(refLengthPx, calibration) : null;

  const d12 = dist2d(P1, P2);
  const d23 = dist2d(P2, P3);
  const d13 = dist2d(P1, P3);

  const segP1P2 = makeLinearMetric("seg_p1_p2", "Segment |P1-P2|", "Segments", d12, calibration);
  const segP2P3 = makeLinearMetric("seg_p2_p3", "Segment |P2-P3|", "Segments", d23, calibration);
  const segP1P3 = makeLinearMetric("seg_p1_p3", "Chord |P1-P3|", "Segments", d13, calibration);

  const polylinePrimaryPx = d12 + d23;
  const polylineP1P2P3 = makeLinearMetric(
    "polyline_p1_p2_p3",
    "Polyline |P1-P2| + |P2-P3|",
    "Perimeter",
    polylinePrimaryPx,
    calibration,
  );

  const perimeterPx = d12 + d23 + d13;
  const trianglePerimeter = makeLinearMetric(
    "triangle_perimeter",
    "Triangle perimeter (P1-P2-P3)",
    "Perimeter",
    perimeterPx,
    calibration,
  );

  const chain = [
    { id: "P1", ...P1 },
    { id: "P2", ...P2 },
    { id: "P3", ...P3 },
    ...extraPoints.map((pt, idx) => ({ id: pt.id || `P${idx + 4}`, x: pt.x, y: pt.y })),
  ];

  const extraSegments = [];
  for (let i = 3; i < chain.length; i++) {
    const prev = chain[i - 1];
    const curr = chain[i];
    const lenPx = dist2d(prev, curr);
    extraSegments.push(
      makeLinearMetric(
        `seg_${prev.id.toLowerCase()}_${curr.id.toLowerCase()}`,
        `Segment |${prev.id}-${curr.id}|`,
        "Extra segments",
        lenPx,
        calibration,
      ),
    );
  }

  const totalPolylinePx = polylineLength(chain);
  const totalPolyline = extraPoints.length > 0
    ? makeLinearMetric(
      "polyline_total",
      `Total polyline (P1–${chain[chain.length - 1].id})`,
      "Perimeter",
      totalPolylinePx,
      calibration,
    )
    : polylineP1P2P3;

  const angleP1P2P3 = makeAngleMetric("angle_p1_p2_p3", "Interior angle ∠P1-P2-P3", angle3PointsDeg(P1, P2, P3));
  const angleP2P1P3 = makeAngleMetric("angle_p2_p1_p3", "Interior angle ∠P2-P1-P3", angle3PointsDeg(P2, P1, P3));
  const angleP1P3P2 = makeAngleMetric("angle_p1_p3_p2", "Interior angle ∠P1-P3-P2", angle3PointsDeg(P1, P3, P2));

  const anglesValid =
    angleP1P2P3.deg !== null &&
    angleP2P1P3.deg !== null &&
    angleP1P3P2.deg !== null;
  const angleSumDeg = anglesValid ? angleP1P2P3.deg + angleP2P1P3.deg + angleP1P3P2.deg : null;

  const effectiveMag = calibrated ? Number(calibration.magnificationFactor ?? 1.0) : 1.0;
  const warnings = [];
  if (!calibrated) {
    warnings.push("Uncalibrated image: linear measurements are reported in pixels only.");
  }
  if (calibrated && Math.abs(effectiveMag - 1.0) > 1e-6) {
    warnings.push(`Radiographic magnification factor applied (×${effectiveMag.toFixed(2)}).`);
  } else if (calibrated && Math.abs(Number(magnificationFactor) - 1.0) > 1e-6) {
    warnings.push(
      `Requested magnification factor (×${Number(magnificationFactor).toFixed(2)}) ignored because calibration is already defined on the object plane.`,
    );
  }
  if (!anglesValid) {
    warnings.push("Degenerate triangle: coincident vertices leave one or more interior angles undefined.");
  }

  const calibrationRows = [
    {
      id: "calibration_scale",
      label: "Effective spatial scale",
      group: "Calibration",
      value: calibrated ? calibration.pixelsPerMm : null,
      valuePx: null,
      unit: calibrated ? "px/mm" : "",
      status: calibration.kind,
    },
    {
      id: "calibration_magnification_factor",
      label: "Radiographic magnification factor",
      group: "Calibration",
      value: effectiveMag,
      valuePx: null,
      unit: "ratio",
      status: "provenance",
    },
  ];
  if (refLengthPx !== null) {
    calibrationRows.push(
      makeLinearMetric("calibration_reference_segment", "Reference segment |REF_1-REF_2|", "Calibration", refLengthPx, calibration),
    );
  }

  const measures = [
    segP1P2,
    segP2P3,
    segP1P3,
    ...extraSegments,
    polylineP1P2P3,
    ...(extraPoints.length > 0 ? [totalPolyline] : []),
    trianglePerimeter,
    angleP1P2P3,
    angleP2P1P3,
    angleP1P3P2,
    {
      id: "angle_triangle_sum",
      label: "Triangle interior angle sum",
      group: "Angles",
      value: angleSumDeg,
      valuePx: null,
      unit: "deg",
      status: anglesValid ? "verified-180" : "degenerate",
    },
    ...calibrationRows,
  ];

  return {
    calibrated,
    calibration,
    refLengthPx,
    refLengthMm,
    segments: {
      p1p2: segP1P2,
      p2p3: segP2P3,
      p1p3: segP1P3,
      extra: extraSegments,
    },
    polyline: polylineP1P2P3,
    totalPolyline,
    perimeter: trianglePerimeter,
    angles: {
      p1p2p3: angleP1P2P3,
      p2p1p3: angleP2P1P3,
      p1p3p2: angleP1P3P2,
      sumDeg: angleSumDeg,
    },
    chain,
    measures,
    warnings,
  };
}

export function activeReviewPointIds({ calibrationMode = "none", extraPoints = [] } = {}) {
  const base = calibrationMode === "ruler" ? ["REF_1", "REF_2", "P1", "P2", "P3"] : ["P1", "P2", "P3"];
  const extras = Array.isArray(extraPoints)
    ? extraPoints.map((pt) => pt?.id).filter((id) => typeof id === "string" && id.length > 0)
    : [];
  return [...base, ...extras];
}

// Compute arc polyline points for the interior angle at vertex B between rays B->A and B->C.
export function buildAngleArcPoints(a, b, c, radiusPx = 28, steps = 20) {
  const lenA = dist2d(b, a);
  const lenC = dist2d(b, c);
  if (lenA <= 1e-6 || lenC <= 1e-6) return null;

  const r = Math.max(8, Math.min(radiusPx, lenA * 0.42, lenC * 0.42));
  const angA = Math.atan2(a.y - b.y, a.x - b.x);
  const angC = Math.atan2(c.y - b.y, c.x - b.x);

  let delta = angC - angA;
  while (delta > Math.PI) delta -= 2 * Math.PI;
  while (delta < -Math.PI) delta += 2 * Math.PI;

  const points = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const theta = angA + delta * t;
    points.push({
      x: b.x + Math.cos(theta) * r,
      y: b.y + Math.sin(theta) * r,
    });
  }
  const midTheta = angA + delta * 0.5;
  const labelPoint = {
    x: b.x + Math.cos(midTheta) * (r + 14),
    y: b.y + Math.sin(midTheta) * (r + 14),
  };
  return { points, labelPoint, radiusPx: r };
}

export function buildOverlays({ landmarks, extraPoints = [], calibration, showReference = true }) {
  const overlays = [];
  const { REF_1, REF_2, P1, P2, P3 } = landmarks || {};

  if (showReference && REF_1 && REF_2) {
    const refPx = dist2d(REF_1, REF_2);
    const refLabel = refPx <= 1e-6
      ? "REF 0 px (invalid)"
      : isCalibrated(calibration) && calibration.kind === "ruler"
        ? `REF ${formatLength(refPx, calibration, 1)} (${refPx.toFixed(1)} px)`
        : `REF ${refPx.toFixed(1)} px`;
    overlays.push({
      type: "segment",
      a: REF_1,
      b: REF_2,
      color: "#f59e0b",
      width: 2.25,
      label: refLabel,
    });
  }

  if (P1 && P2) {
    overlays.push({
      type: "segment",
      a: P1,
      b: P2,
      color: "#22c55e",
      width: 2.0,
      label: `|P1-P2| ${formatLength(dist2d(P1, P2), calibration, 2)}`,
    });
  }
  if (P2 && P3) {
    overlays.push({
      type: "segment",
      a: P2,
      b: P3,
      color: "#22c55e",
      width: 2.0,
      label: `|P2-P3| ${formatLength(dist2d(P2, P3), calibration, 2)}`,
    });
  }
  if (P1 && P3) {
    overlays.push({
      type: "segment",
      a: P1,
      b: P3,
      color: "#38bdf8",
      width: 1.75,
      dash: [6, 4],
      label: `|P1-P3| ${formatLength(dist2d(P1, P3), calibration, 2)}`,
    });
  }

  // Extra polyline segments (P3-P4, P4-P5, ...)
  let prev = P3;
  for (let i = 0; i < extraPoints.length; i++) {
    const curr = extraPoints[i];
    if (prev && curr) {
      const prevLabel = i === 0 ? "P3" : extraPoints[i - 1].id;
      overlays.push({
        type: "segment",
        a: prev,
        b: curr,
        color: "#a78bfa",
        width: 2.0,
        label: `|${prevLabel}-${curr.id}| ${formatLength(dist2d(prev, curr), calibration, 2)}`,
      });
    }
    prev = curr;
  }

  // Interior angle arc at P2 (∠P1-P2-P3)
  if (P1 && P2 && P3) {
    const deg = angle3PointsDeg(P1, P2, P3);
    const arc = buildAngleArcPoints(P1, P2, P3, 30, 20);
    if (deg !== null && arc) {
      overlays.push({
        type: "polyline",
        points: arc.points,
        color: "#38bdf8",
        width: 1.75,
      });
      overlays.push({
        type: "label",
        point: arc.labelPoint,
        text: `∠P2 ${deg.toFixed(1)}°`,
        color: "#38bdf8",
      });
    }
  }

  return overlays;
}

export function buildOutputArtifacts({
  measurement,
  calibration,
  settings,
  landmarks,
  extraPoints = [],
  landmarkReview = null,
  inputMeta,
  annotatedPngBytes,
}) {
  const stem = baseStem(inputMeta?.name || "dental-film");
  const csvMeasures = landmarkReview?.hasUntouched
    ? [
        ...measurement.measures,
        {
          id: "landmark_review",
          label: "Landmark review status",
          group: "Provenance",
          value: null,
          valuePx: null,
          unit: "",
          status: landmarkReview.status,
          citation: landmarkReview.warning,
        },
      ]
    : measurement.measures;
  const csvText = buildMetricsCsv(csvMeasures, { decimals: 3 });

  const landmarkMap = {
    REF_1: landmarks.REF_1 ?? null,
    REF_2: landmarks.REF_2 ?? null,
    P1: landmarks.P1,
    P2: landmarks.P2,
    P3: landmarks.P3,
  };
  for (const pt of extraPoints) {
    landmarkMap[pt.id] = { x: pt.x, y: pt.y };
  }

  const record = buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputName: inputMeta?.name || "",
    imageWidth: inputMeta?.width ?? 0,
    imageHeight: inputMeta?.height ?? 0,
    calibration: {
      ...calibration,
      requestedMode: settings.calibrationMode,
      requestedReferencePlane: settings.referencePlane ?? "object",
      requestedMagnificationFactor: settings.magnificationFactor,
    },
    notation: "none",
    parameters: {
      calibrationMode: settings.calibrationMode,
      referenceMm: settings.referenceMm,
      referencePlane: settings.referencePlane ?? "object",
      manualPixelsPerMm: settings.manualPixelsPerMm,
      magnificationFactor: settings.magnificationFactor,
      pointCount: 3 + extraPoints.length,
    },
    landmarks: landmarkMap,
    results: {
      calibrated: measurement.calibrated,
      ...(landmarkReview
        ? {
            landmarkReview: {
              status: landmarkReview.status,
              placedCount: landmarkReview.placedCount,
              totalCount: landmarkReview.totalCount,
              untouchedLandmarks: [...landmarkReview.untouchedLandmarks],
            },
          }
        : {}),
      segments: {
        p1p2: { px: measurement.segments.p1p2.px, mm: measurement.segments.p1p2.mm },
        p2p3: { px: measurement.segments.p2p3.px, mm: measurement.segments.p2p3.mm },
        p1p3: { px: measurement.segments.p1p3.px, mm: measurement.segments.p1p3.mm },
        extra: measurement.segments.extra.map((s) => ({ id: s.id, label: s.label, px: s.px, mm: s.mm })),
      },
      polyline: { px: measurement.polyline.px, mm: measurement.polyline.mm },
      totalPolyline: { px: measurement.totalPolyline.px, mm: measurement.totalPolyline.mm },
      trianglePerimeter: { px: measurement.perimeter.px, mm: measurement.perimeter.mm },
      anglesDeg: {
        p1p2p3: measurement.angles.p1p2p3.deg,
        p2p1p3: measurement.angles.p2p1p3.deg,
        p1p3p2: measurement.angles.p1p3p2.deg,
        sum: measurement.angles.sumDeg,
      },
    },
    warnings: measurement.warnings,
  });

  record.disclaimer = DISCLAIMER;

  const jsonText = `${JSON.stringify(record, null, 2)}\n`;
  const csvFile = new File([csvText], `${stem}_film_ruler_metrics.csv`, { type: "text/csv" });
  const pngFile = new File([annotatedPngBytes], `${stem}_annotated.png`, { type: "image/png" });
  const jsonFile = new File([jsonText], `${stem}_provenance.json`, { type: "application/json" });

  return {
    record,
    csvText,
    jsonText,
    files: {
      metrics: { description: "Ruler metrics (CSV)", file: csvFile, viewable: true },
      annotated: { description: "Annotated radiograph (PNG)", file: pngFile, viewable: true },
      provenance: { description: "Provenance report (JSON)", file: jsonFile, viewable: true },
    },
  };
}
