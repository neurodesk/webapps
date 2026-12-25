// Pure endodontic root canal curvature & working-length math engine.
// Implements Schneider (1971), Weine (1982), Pruett et al. (1997),
// Catmull-Rom curved arc length, and known-file-length radiographic calibration.
import {
  calibrationFromPixelsPerMm,
  calibrationFromRuler,
  calibrationWithAnisotropicRatio,
  isAnisotropicCalibration,
  isCalibrated,
  pxToMm,
  uncalibrated,
} from "@neurodesk/dental-core/calibration";
import {
  angle3PointsDeg,
  circumcircle3Points,
  cross2d,
  dist2d,
  fitCircleLeastSquares,
  polylineLength,
  projectPointOnLine,
  radToDeg,
  sampleCatmullRom,
  sub2d,
  vectorAngleDeg,
} from "@neurodesk/dental-core/geometry2d";
import { SCHNEIDER_BANDS, SCHNEIDER_BAND_EXTENSION_NOTE } from "../config.js";

const TWO_PI = Math.PI * 2;
const MIN_SEGMENT_PX = 1e-3;
const COLLINEAR_SINE_EPS = 1e-5;
const MAX_FINITE_RADIUS_PX = 1e6;

function isPoint(pt) {
  return Boolean(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));
}

function normPositiveAngle(rad) {
  return ((rad % TWO_PI) + TWO_PI) % TWO_PI;
}

export function classifySchneider(angleDeg) {
  if (!Number.isFinite(angleDeg)) return null;
  for (const band of SCHNEIDER_BANDS) {
    if (angleDeg <= band.maxDeg) {
      return {
        id: band.id,
        label: band.label,
      };
    }
  }
  return {
    id: "severe",
    label: SCHNEIDER_BANDS[SCHNEIDER_BANDS.length - 1].label,
  };
}

export function resolveCalibration({
  fileStart = null,
  fileEnd = null,
  knownFileLengthMm = 21.0,
  pixelsPerMm = 0,
  imageCalibration = null,
} = {}) {
  if (Number.isFinite(pixelsPerMm) && pixelsPerMm > 0) {
    const base = calibrationFromPixelsPerMm(pixelsPerMm, {
      plane: "image plane",
      note: `Manual scale: ${pixelsPerMm.toFixed(2)} px/mm`,
    });
    return calibrationWithAnisotropicRatio({
      calibration: base,
      dicomCalibration: imageCalibration,
    });
  }

  if (
    isPoint(fileStart) &&
    isPoint(fileEnd) &&
    dist2d(fileStart, fileEnd) > MIN_SEGMENT_PX &&
    Number.isFinite(knownFileLengthMm) &&
    knownFileLengthMm > 0
  ) {
    const base = calibrationFromRuler(fileStart, fileEnd, knownFileLengthMm, {
      kind: "known-object",
      plane: "root canal plane",
      label: "Reference endodontic file",
    });
    return calibrationWithAnisotropicRatio({
      calibration: base,
      dicomCalibration: imageCalibration,
      rulerP1: fileStart,
      rulerP2: fileEnd,
      knownMm: knownFileLengthMm,
    });
  }

  if (isCalibrated(imageCalibration)) {
    return imageCalibration;
  }

  if (isAnisotropicCalibration(imageCalibration)) {
    return imageCalibration;
  }

  return uncalibrated(
    "Uncalibrated radiograph; place F1–F2 reference file or enter px/mm to report millimetres.",
  );
}

export function computePruettCircle(curveStart, midCurve, apex, curvedSpline, calibration) {
  const vBM = sub2d(midCurve, curveStart);
  const vBC = sub2d(apex, curveStart);
  const lenBM = Math.hypot(vBM.x, vBM.y);
  const lenBC = Math.hypot(vBC.x, vBC.y);
  const sinMag = lenBM > MIN_SEGMENT_PX && lenBC > MIN_SEGMENT_PX
    ? Math.abs(cross2d(vBM, vBC)) / (lenBM * lenBC)
    : 0;

  const circle = sinMag >= COLLINEAR_SINE_EPS
    ? circumcircle3Points(curveStart, midCurve, apex)
    : null;

  if (!circle || !Number.isFinite(circle.radius) || circle.radius > MAX_FINITE_RADIUS_PX) {
    return {
      isInfinite: true,
      radiusPx: null,
      radiusMm: null,
      center: null,
      sweepAngleDeg: 0,
      arcPoints: [],
      leastSquares: null,
      citation: "Pruett et al. 1997",
    };
  }

  const thetaB = Math.atan2(curveStart.y - circle.cy, curveStart.x - circle.cx);
  const thetaM = Math.atan2(midCurve.y - circle.cy, midCurve.x - circle.cx);
  const thetaC = Math.atan2(apex.y - circle.cy, apex.x - circle.cx);

  const posBC = normPositiveAngle(thetaC - thetaB);
  const posBM = normPositiveAngle(thetaM - thetaB);
  const goesPositive = posBM <= posBC;
  const sweepRad = goesPositive ? posBC : TWO_PI - posBC;
  const dir = goesPositive ? 1 : -1;
  const sweepAngleDeg = radToDeg(sweepRad);

  const arcSamples = 48;
  const arcPoints = [];
  for (let i = 0; i <= arcSamples; i++) {
    const theta = thetaB + dir * (i / arcSamples) * sweepRad;
    arcPoints.push({
      x: circle.cx + circle.radius * Math.cos(theta),
      y: circle.cy + circle.radius * Math.sin(theta),
    });
  }

  const lsFit = Array.isArray(curvedSpline) && curvedSpline.length >= 3
    ? fitCircleLeastSquares(curvedSpline)
    : null;
  const leastSquares = lsFit && Number.isFinite(lsFit.radius) && lsFit.radius <= MAX_FINITE_RADIUS_PX
    ? {
        cx: lsFit.cx,
        cy: lsFit.cy,
        radiusPx: lsFit.radius,
        radiusMm: pxToMm(lsFit.radius, calibration),
        rmsErrorPx: lsFit.rmsError,
        rmsErrorMm: pxToMm(lsFit.rmsError, calibration),
      }
    : null;

  return {
    isInfinite: false,
    radiusPx: circle.radius,
    radiusMm: pxToMm(circle.radius, calibration),
    center: { x: circle.cx, y: circle.cy },
    sweepAngleDeg,
    arcPoints,
    leastSquares,
    citation: "Pruett et al. 1997",
  };
}

export function analyzeCanalCurvature(
  {
    landmarks,
    settings = {},
    imageCalibration = null,
    imageWidth = null,
    imageHeight = null,
  },
  { onProgress } = {},
) {
  onProgress?.(0.1, "Validating canal landmarks…");

  const A = landmarks?.orifice;
  const B = landmarks?.curveStart;
  const M = landmarks?.midCurve;
  const C = landmarks?.apex;
  const F1 = isPoint(landmarks?.fileStart) ? landmarks.fileStart : null;
  const F2 = isPoint(landmarks?.fileEnd) ? landmarks.fileEnd : null;

  if (!isPoint(A) || !isPoint(B) || !isPoint(M) || !isPoint(C)) {
    throw new Error("Place all four canal landmarks (A, B, M, C) before measuring curvature.");
  }

  const coronalPx = dist2d(A, B);
  const chordBC = dist2d(B, C);
  const apicalSegPx = dist2d(M, C);
  if (coronalPx <= MIN_SEGMENT_PX) {
    throw new Error("Landmarks A (orifice) and B (curve start) must be distinct points.");
  }
  if (chordBC <= MIN_SEGMENT_PX) {
    throw new Error("Landmarks B (curve start) and C (apex) must be distinct points.");
  }
  if (apicalSegPx <= MIN_SEGMENT_PX) {
    throw new Error("Landmarks M (mid-curve) and C (apex) must be distinct points.");
  }

  onProgress?.(0.3, "Resolving radiographic calibration…");

  const calibration = resolveCalibration({
    fileStart: F1,
    fileEnd: F2,
    knownFileLengthMm: settings.knownFileLengthMm ?? 21.0,
    pixelsPerMm: settings.pixelsPerMm ?? 0,
    imageCalibration,
  });
  const isAnisotropic = isAnisotropicCalibration(calibration);
  const calibrated = isCalibrated(calibration) || isAnisotropic;

  const toEval = isAnisotropic
    ? (pt) => ({ x: pt.x * calibration.colMmPerPx, y: pt.y * calibration.rowMmPerPx })
    : (pt) => pt;
  const fromEval = isAnisotropic
    ? (pt) => ({ x: pt.x / calibration.colMmPerPx, y: pt.y / calibration.rowMmPerPx })
    : (pt) => pt;
  const evalCal = isAnisotropic
    ? calibrationFromPixelsPerMm(1, {
        plane: calibration.plane || "DICOM anisotropic pixel spacing",
        note: calibration.note,
      })
    : calibration;

  const A_e = toEval(A);
  const B_e = toEval(B);
  const M_e = toEval(M);
  const C_e = toEval(C);

  onProgress?.(0.55, "Computing Schneider, Weine, and Pruett geometry…");

  // Schneider (1971): exterior deviation angle between coronal axis A->B and chord B->C.
  const interiorABC = angle3PointsDeg(A_e, B_e, C_e);
  const schneiderAngleDeg = Math.max(0, Math.min(180, 180 - interiorABC));
  const schneiderCategory = classifySchneider(schneiderAngleDeg);

  // Weine (1982): angle between coronal axis A->B and apical tangent direction M->C.
  const weineAngleDeg = Math.max(0, Math.min(180, vectorAngleDeg(A_e, B_e, M_e, C_e)));

  // S-shaped / double-curvature check: perpendicular distance of M from chord B->C.
  const chordBC_e = dist2d(B_e, C_e);
  const midProj = projectPointOnLine(M_e, B_e, C_e);
  const midOffsetEval = midProj ? midProj.distance : 0;
  const midProjPx = projectPointOnLine(M, B, C);
  const midOffsetPx = midProjPx ? midProjPx.distance : 0;
  const sShapedCurveSuspected = schneiderAngleDeg <= 10 && midOffsetEval > 0.15 * chordBC_e;

  // Catmull-Rom curved segment B -> M -> C and full working path A -> B -> M -> C.
  const curvedSplineEval = sampleCatmullRom([B_e, M_e, C_e], 24);
  const curvedSpline = isAnisotropic ? curvedSplineEval.map(fromEval) : curvedSplineEval;
  const fullSpline = [A, ...curvedSpline];

  const pruettEval = computePruettCircle(B_e, M_e, C_e, curvedSplineEval, evalCal);
  const pruett = isAnisotropic
    ? {
        ...pruettEval,
        radiusPx: null,
        center: pruettEval.center ? fromEval(pruettEval.center) : null,
        arcPoints: pruettEval.arcPoints.map(fromEval),
        leastSquares: pruettEval.leastSquares
          ? {
              ...pruettEval.leastSquares,
              cx: pruettEval.leastSquares.cx / calibration.colMmPerPx,
              cy: pruettEval.leastSquares.cy / calibration.rowMmPerPx,
              radiusPx: null,
              rmsErrorPx: null,
            }
          : null,
      }
    : pruettEval;

  onProgress?.(0.8, "Computing curved working length and tortuosity…");

  const curvedPx = polylineLength(curvedSpline);
  const workingLengthPx = coronalPx + curvedPx;
  const chordPx = dist2d(A, C);
  const coronalEval = dist2d(A_e, B_e);
  const curvedEval = polylineLength(curvedSplineEval);
  const workingLengthEval = coronalEval + curvedEval;
  const chordEval = dist2d(A_e, C_e);
  const tortuosityRatio = chordEval > MIN_SEGMENT_PX ? workingLengthEval / chordEval : null;
  const fileRefPx = F1 && F2 ? dist2d(F1, F2) : null;

  const lengths = {
    coronalPx,
    coronalMm: isAnisotropic ? coronalEval : pxToMm(coronalPx, calibration),
    curvedPx,
    curvedMm: isAnisotropic ? curvedEval : pxToMm(curvedPx, calibration),
    workingLengthPx,
    workingLengthMm: isAnisotropic ? workingLengthEval : pxToMm(workingLengthPx, calibration),
    chordPx,
    chordMm: isAnisotropic ? chordEval : pxToMm(chordPx, calibration),
    tortuosityRatio,
    fileRefPx,
  };

  const warnings = [];
  if (isAnisotropic) {
    warnings.push(
      `DICOM pixel spacing is anisotropic (${calibration.rowMmPerPx.toFixed(4)} mm/row × ${calibration.colMmPerPx.toFixed(4)} mm/col); curvature angles and lengths are corrected using row and column spacing.`,
    );
  } else if (!calibrated) {
    warnings.push(
      "Radiograph is uncalibrated; millimetre values are omitted. Place F1–F2 reference file or enter px/mm.",
    );
  }
  if (pruett.isInfinite) {
    warnings.push(
      "Curved segment landmarks (B, M, C) are collinear; Pruett radius of curvature is infinite (straight canal).",
    );
  }
  if (sShapedCurveSuspected) {
    warnings.push(
      `Possible S-shaped / double curvature detected (M deviates ${midOffsetPx.toFixed(1)} px, ${((midOffsetPx / chordBC) * 100).toFixed(0)}% of the B–C chord, while Schneider angle is ${schneiderAngleDeg.toFixed(1)}°). Schneider's chord angle underestimates S-shaped / multi-planar curvature; review the Weine angle (${weineAngleDeg.toFixed(1)}°) and Pruett radius.`,
    );
  }
  if ((F1 && !F2) || (!F1 && F2)) {
    warnings.push(
      "Only one reference file endpoint is placed; place both F1 and F2 to calibrate from the file length.",
    );
  }

  const lengthUnit = calibrated ? "mm" : "px";
  const pickLen = (mm, px) => (calibrated ? mm : px);

  const measures = [
    {
      id: "schneider_angle",
      label: "Schneider curvature angle",
      group: "Curvature",
      value: schneiderAngleDeg,
      unit: "deg",
      valuePx: null,
      status: schneiderCategory.label,
      citation: "Schneider 1971",
    },
    {
      id: "weine_angle",
      label: "Weine curvature angle",
      group: "Curvature",
      value: weineAngleDeg,
      unit: "deg",
      valuePx: null,
      status: "measured",
      citation: "Weine 1982",
    },
    {
      id: "pruett_radius",
      label: "Pruett radius of curvature (3-point circle)",
      group: "Curvature",
      value: pruett.isInfinite ? null : pickLen(pruett.radiusMm, pruett.radiusPx),
      unit: pruett.isInfinite ? "" : lengthUnit,
      valuePx: pruett.isInfinite ? null : pruett.radiusPx,
      status: pruett.isInfinite ? "infinite (straight canal)" : calibrated ? "calibrated" : "uncalibrated-px",
      citation: "Pruett et al. 1997",
    },
    {
      id: "pruett_arc_sweep",
      label: "Pruett circular arc sweep angle",
      group: "Curvature",
      value: pruett.sweepAngleDeg,
      unit: "deg",
      valuePx: null,
      status: pruett.isInfinite ? "straight" : "measured",
      citation: "Pruett et al. 1997",
    },
    {
      id: "pruett_ls_radius",
      label: "Spline least-squares fitted radius",
      group: "Curvature",
      value: pruett.leastSquares ? pickLen(pruett.leastSquares.radiusMm, pruett.leastSquares.radiusPx) : null,
      unit: pruett.leastSquares ? lengthUnit : "",
      valuePx: pruett.leastSquares ? pruett.leastSquares.radiusPx : null,
      status: pruett.leastSquares ? "measured" : "straight",
      citation: "Pruett et al. 1997",
    },
    {
      id: "working_length",
      label: "Curved working length (A→B→M→C)",
      group: "Working length",
      value: pickLen(lengths.workingLengthMm, lengths.workingLengthPx),
      unit: lengthUnit,
      valuePx: lengths.workingLengthPx,
      status: calibrated ? "calibrated" : "uncalibrated-px",
      citation: "Catmull-Rom spline",
    },
    {
      id: "coronal_length",
      label: "Straight coronal segment (A→B)",
      group: "Working length",
      value: pickLen(lengths.coronalMm, lengths.coronalPx),
      unit: lengthUnit,
      valuePx: lengths.coronalPx,
      status: calibrated ? "calibrated" : "uncalibrated-px",
      citation: "Schneider 1971",
    },
    {
      id: "curved_segment_length",
      label: "Curved apical segment (B→M→C)",
      group: "Working length",
      value: pickLen(lengths.curvedMm, lengths.curvedPx),
      unit: lengthUnit,
      valuePx: lengths.curvedPx,
      status: calibrated ? "calibrated" : "uncalibrated-px",
      citation: "Catmull-Rom spline",
    },
    {
      id: "straight_chord_length",
      label: "Straight-line chord length (A→C)",
      group: "Working length",
      value: pickLen(lengths.chordMm, lengths.chordPx),
      unit: lengthUnit,
      valuePx: lengths.chordPx,
      status: calibrated ? "calibrated" : "uncalibrated-px",
      citation: "Euclidean chord",
    },
    {
      id: "tortuosity_ratio",
      label: "Canal tortuosity ratio (arc / chord)",
      group: "Working length",
      value: lengths.tortuosityRatio,
      unit: "ratio",
      valuePx: null,
      status: "measured",
      citation: "Arc-to-chord ratio",
    },
    {
      id: "calibration_scale",
      label: "Spatial calibration scale",
      group: "Calibration",
      value: isCalibrated(calibration) ? calibration.pixelsPerMm : null,
      unit: isCalibrated(calibration) ? "px/mm" : isAnisotropic ? "mm/px (anisotropic)" : "",
      valuePx: fileRefPx,
      status: isAnisotropic
        ? `${calibration.rowMmPerPx.toFixed(4)}×${calibration.colMmPerPx.toFixed(4)} mm/px`
        : calibration.kind,
      citation: calibration.note,
    },
  ];

  onProgress?.(1.0, "Canal curvature measurement complete");

  return {
    imageWidth,
    imageHeight,
    landmarks: {
      orifice: { x: A.x, y: A.y },
      curveStart: { x: B.x, y: B.y },
      midCurve: { x: M.x, y: M.y },
      apex: { x: C.x, y: C.y },
      fileStart: F1 ? { x: F1.x, y: F1.y } : null,
      fileEnd: F2 ? { x: F2.x, y: F2.y } : null,
    },
    calibration: {
      kind: calibration.kind,
      pixelsPerMm: calibration.pixelsPerMm,
      mmPerPixel: calibration.mmPerPixel,
      magnificationFactor: calibration.magnificationFactor ?? 1,
      plane: calibration.plane ?? null,
      referencePx: calibration.referencePx ?? null,
      referenceMm: calibration.referenceMm ?? null,
      anisotropic: isAnisotropic,
      rowMmPerPx: calibration.rowMmPerPx ?? null,
      colMmPerPx: calibration.colMmPerPx ?? null,
      note: calibration.note ?? "",
      calibrated,
    },
    schneider: {
      angleDeg: schneiderAngleDeg,
      category: schneiderCategory,
      midOffsetPx,
      sShapedCurveSuspected,
      bandExtensionNote: SCHNEIDER_BAND_EXTENSION_NOTE,
      citation: "Schneider 1971",
    },
    weine: {
      angleDeg: weineAngleDeg,
      citation: "Weine 1982",
    },
    pruett,
    lengths,
    curvedSpline,
    fullSpline,
    measures,
    warnings,
  };
}
