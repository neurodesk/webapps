// Pure longitudinal lateral cephalogram superimposition engine:
// - Independent T1 & T2 physical calibration (isotropic scaleRatio = pxPerMmT1 / pxPerMmT2;
//   never applies anisotropic shear and never fabricates mm when uncalibrated)
// - 2D proper rigid Kabsch/Procrustes registration (det(R) = +1, no reflection)
//   for landmark-based cranial-base (S, N, Se, AW), maxillary (ANS, PNS), and
//   mandibular (Pg, Me, Go) approximate fits, plus Steiner S–N at Sella
// - Pancherz (1982) Sagittal Occlusal (SO) analysis with facing-invariant anterior OL/OLp
//   grid transferred via cranial-base superimposition and exact skeletal + dental decomposition
// - Facing-invariant standard angular deltas (ΔSNA, ΔSNB, ΔANB, ΔSN-GoMe, ΔU1-SN, ΔIMPA)
// - Per-landmark 2D displacement vectors (Δanterior, Δinferior, magnitude)

import {
  angle3PointsDeg,
  calibrationFromDicomMeta,
  calibrationFromPixelsPerMm,
  calibrationWithAnisotropicRatio,
  DENTAL_DISCLAIMER,
  dist2d,
  dot2d,
  isAnisotropicCalibration,
  isCalibrated,
  sub2d,
  uncalibrated,
  unit2d,
  vectorAngleDeg,
} from "@neurodesk/dental-core";
import { LANDMARK_DEFS, METHOD_MAP } from "../config.js";

const EPS = 1e-9;

function validPoint(landmarks, id) {
  const pt = landmarks?.[id];
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  return { x: Number(pt.x), y: Number(pt.y) };
}

function wrapAngleRad(rad) {
  let a = rad;
  while (a <= -Math.PI) a += 2 * Math.PI;
  while (a > Math.PI) a -= 2 * Math.PI;
  return a;
}

function radToDeg(rad) {
  return (rad * 180) / Math.PI;
}

/**
 * Resolve spatial calibration for one radiograph (T1 or T2) from manual px/mm,
 * decoded DICOM calibration, raw DICOM metadata, or uncalibrated fallback.
 */
export function resolveTimepointCalibration({
  pxPerMm = 0,
  dicomCalibration = null,
  dicomMeta = null,
  label = "radiograph",
} = {}) {
  const effectiveDicomCal =
    dicomCalibration ?? (dicomMeta ? calibrationFromDicomMeta(dicomMeta) : null);
  if (Number.isFinite(pxPerMm) && pxPerMm > 0) {
    const base = calibrationFromPixelsPerMm(pxPerMm, {
      plane: "image plane",
      note: `Manual ${label} scale (${pxPerMm} px/mm)`,
    });
    return calibrationWithAnisotropicRatio({
      calibration: base,
      dicomCalibration: effectiveDicomCal,
    });
  }
  if (effectiveDicomCal && (isCalibrated(effectiveDicomCal) || isAnisotropicCalibration(effectiveDicomCal))) {
    return effectiveDicomCal;
  }
  return uncalibrated(`Uncalibrated ${label}; linear outputs stay in pixels (px).`);
}

function axisSpacing(cal) {
  if (isAnisotropicCalibration(cal)) {
    return {
      rowMmPerPx: cal.rowMmPerPx,
      colMmPerPx: cal.colMmPerPx,
      calibrated: true,
      anisotropic: true,
    };
  }
  if (isCalibrated(cal)) {
    const mm = 1 / cal.pixelsPerMm;
    return {
      rowMmPerPx: mm,
      colMmPerPx: mm,
      calibrated: true,
      anisotropic: false,
    };
  }
  return {
    rowMmPerPx: null,
    colMmPerPx: null,
    calibrated: false,
    anisotropic: false,
  };
}

/**
 * Resolve paired calibration state for T1 and T2.
 * Both T1 and T2 must be calibrated to emit physical millimetres; otherwise linear
 * results stay in uncalibrated pixels without fabricating mm.
 * Preserves DICOM row/column aspect ratio when either timepoint has anisotropic pixel spacing.
 */
export function resolvePairCalibration(calibrationT1, calibrationT2) {
  const cal1 = calibrationT1 ?? uncalibrated("Uncalibrated T1 radiograph.");
  const cal2 = calibrationT2 ?? uncalibrated("Uncalibrated T2 radiograph.");
  const sp1 = axisSpacing(cal1);
  const sp2 = axisSpacing(cal2);
  const ok1 = sp1.calibrated;
  const ok2 = sp2.calibrated;
  const anisotropic = sp1.anisotropic || sp2.anisotropic;
  const t1AspectY = sp1.anisotropic ? sp1.rowMmPerPx / sp1.colMmPerPx : 1;
  const t2AspectY = sp2.anisotropic ? sp2.rowMmPerPx / sp2.colMmPerPx : 1;

  let anisotropicWarning = null;
  if (anisotropic) {
    const parts = [];
    if (sp1.anisotropic) {
      parts.push(`T1 ${sp1.rowMmPerPx.toFixed(4)}×${sp1.colMmPerPx.toFixed(4)} mm/px`);
    }
    if (sp2.anisotropic) {
      parts.push(`T2 ${sp2.rowMmPerPx.toFixed(4)}×${sp2.colMmPerPx.toFixed(4)} mm/px`);
    }
    anisotropicWarning = `DICOM pixel spacing is anisotropic (${parts.join("; ")}); coordinates are aspect-corrected using DICOM row and column spacing before rigid registration.`;
  }

  if (ok1 && ok2) {
    const pxPerMmT1 = 1 / sp1.colMmPerPx;
    const pxPerMmT2 = 1 / sp2.colMmPerPx;
    const scaleX = sp2.colMmPerPx / sp1.colMmPerPx;
    const scaleY = sp2.rowMmPerPx / sp1.colMmPerPx;
    const scaleRatio = scaleX;
    return {
      t1: cal1,
      t2: cal2,
      calibrated: true,
      anisotropic,
      pxPerMmT1,
      pxPerMmT2,
      scaleRatio,
      scaleX,
      scaleY,
      t1AspectY,
      t2AspectY,
      unit: "mm",
      status: "calibrated-mm",
      warning: null,
      anisotropicWarning,
      note: anisotropic
        ? `Calibrated with anisotropic aspect correction (T1 ${sp1.rowMmPerPx.toFixed(4)}×${sp1.colMmPerPx.toFixed(4)}, T2 ${sp2.rowMmPerPx.toFixed(4)}×${sp2.colMmPerPx.toFixed(4)} mm/px)`
        : Math.abs(scaleRatio - 1) > 1e-4
          ? `Calibrated (T1 ${pxPerMmT1.toFixed(2)} px/mm, T2 ${pxPerMmT2.toFixed(2)} px/mm; isotropic T2→T1 scale ${scaleRatio.toFixed(4)}×)`
          : `Calibrated (${pxPerMmT1.toFixed(2)} px/mm on T1 & T2)`,
    };
  }

  let warning = null;
  if (ok1 !== ok2) {
    warning = ok1
      ? "Only Baseline T1 is calibrated; set Follow-up T2 px/mm to compute physical millimetres. Outputs remain in uncalibrated px."
      : "Only Follow-up T2 is calibrated; set Baseline T1 px/mm to compute physical millimetres. Outputs remain in uncalibrated px.";
  }

  return {
    t1: cal1,
    t2: cal2,
    calibrated: false,
    anisotropic,
    pxPerMmT1: null,
    pxPerMmT2: null,
    scaleRatio: 1,
    scaleX: 1,
    scaleY: t2AspectY,
    t1AspectY,
    t2AspectY,
    unit: "px",
    status: "uncalibrated-px",
    warning,
    anisotropicWarning,
    note: "Uncalibrated pair; linear measures remain in pixels (px).",
  };
}

const HANDEDNESS_BASE_AXES = [
  { axis: ["S", "N"], refs: ["Me", "Pg", "B", "Go", "A", "ANS", "L1", "U1", "L6", "U6", "PNS", "Or", "Po"] },
  { axis: ["Po", "Or"], refs: ["Me", "Pg", "B", "Go", "A", "ANS", "L1", "U1", "L6", "U6", "PNS", "N", "S"] },
  { axis: ["PNS", "ANS"], refs: ["Me", "Pg", "B", "Go", "A", "L1", "U1", "Se", "AW"] },
  { axis: ["Go", "Me"], refs: ["ANS", "PNS", "A", "U1", "U6", "Se", "AW"] },
  { axis: ["Se", "AW"], refs: ["Me", "Pg", "B", "Go", "A", "ANS", "L1", "U1"] },
  { axis: ["U6", "U1"], refs: ["Me", "Pg", "Go", "PNS", "ANS", "Se", "AW"] },
];

function tripleTurningSense(landmarks, aId, bId, cId, minSin = 0.05) {
  const a = validPoint(landmarks, aId);
  const b = validPoint(landmarks, bId);
  const c = validPoint(landmarks, cId);
  if (!a || !b || !c) return null;
  const ux = b.x - a.x;
  const uy = b.y - a.y;
  const vx = c.x - a.x;
  const vy = c.y - a.y;
  const lu = Math.hypot(ux, uy);
  const lv = Math.hypot(vx, vy);
  if (lu <= 1e-3 || lv <= 1e-3) return null;
  const sinVal = (ux * vy - uy * vx) / (lu * lv);
  if (Math.abs(sinVal) < minSin) return null;
  return sinVal > 0 ? 1 : -1;
}

/**
 * Rotation-invariant 2D handedness comparison using the signed cross product
 * (turning sense) of a shared non-collinear anatomical triple (preferring S→N→Me).
 * Proper rotations keep the sign; horizontal mirrors reverse it.
 */
export function checkPairHandedness(landmarksT1, landmarksT2, { placedT1 = null, placedT2 = null } = {}) {
  const set1 = placedT1 ? (placedT1 instanceof Set ? placedT1 : new Set(placedT1)) : null;
  const set2 = placedT2 ? (placedT2 instanceof Set ? placedT2 : new Set(placedT2)) : null;
  const isAllowed = (id) => (!set1 || set1.has(id)) && (!set2 || set2.has(id));

  for (const { axis: [aId, bId], refs } of HANDEDNESS_BASE_AXES) {
    if (!isAllowed(aId) || !isAllowed(bId)) continue;
    if (!validPoint(landmarksT1, aId) || !validPoint(landmarksT1, bId)) continue;
    if (!validPoint(landmarksT2, aId) || !validPoint(landmarksT2, bId)) continue;
    for (const cId of refs) {
      if (!isAllowed(cId)) continue;
      const s1 = tripleTurningSense(landmarksT1, aId, bId, cId);
      const s2 = tripleTurningSense(landmarksT2, aId, bId, cId);
      if (s1 !== null && s2 !== null) {
        return {
          status: s1 === s2 ? "same" : "opposite",
          triple: [aId, bId, cId],
          senseT1: s1,
          senseT2: s2,
        };
      }
    }
  }
  return {
    status: "indeterminate",
    triple: null,
    senseT1: null,
    senseT2: null,
  };
}

function buildOppositeHandednessError(handedness, landmarksT1, landmarksT2) {
  const facingT1 = detectFacingSignStrict(landmarksT1);
  const facingT2 = detectFacingSignStrict(landmarksT2);
  const tripleStr = handedness.triple ? handedness.triple.join("→") : "reference landmarks";
  if (facingT1 !== null && facingT2 !== null && facingT1 !== facingT2) {
    const dir1 = facingT1 > 0 ? "right" : "left";
    const dir2 = facingT2 > 0 ? "right" : "left";
    return new Error(
      `Baseline T1 faces ${dir1} while Follow-up T2 faces ${dir2} (reversed turning sense on ${tripleStr}). Flip Follow-up T2 horizontally so both radiographs face the same direction, or verify landmark placement.`,
    );
  }
  return new Error(
    `Baseline T1 and Follow-up T2 have opposite facing handedness (reversed turning sense on ${tripleStr}). Flip Follow-up T2 horizontally so both radiographs face the same direction, or verify landmark placement.`,
  );
}

function scaleLandmarksY(landmarks, aspectY) {
  if (!Number.isFinite(aspectY) || Math.abs(aspectY - 1) <= 1e-12) return landmarks;
  const out = {};
  for (const def of LANDMARK_DEFS) {
    const pt = validPoint(landmarks, def.id);
    if (pt) out[def.id] = { x: pt.x, y: pt.y * aspectY };
  }
  return out;
}

/**
 * Auto-detect lateral cephalogram facing direction from S->N (+1 = right, -1 = left).
 * Fallback to Po->Or if S or N are missing or vertically aligned.
 */
export function detectFacingSignStrict(landmarks) {
  const s = validPoint(landmarks, "S");
  const n = validPoint(landmarks, "N");
  if (s && n && Math.abs(n.x - s.x) > 1e-6) {
    return n.x >= s.x ? 1 : -1;
  }
  const po = validPoint(landmarks, "Po");
  const or = validPoint(landmarks, "Or");
  if (po && or && Math.abs(or.x - po.x) > 1e-6) {
    return or.x >= po.x ? 1 : -1;
  }
  return null;
}

export function detectFacingSign(landmarks) {
  return detectFacingSignStrict(landmarks) ?? 1;
}

/**
 * Exact 2D proper rigid Kabsch/Procrustes registration mapping sourcePts -> targetPts.
 * Reflection is strictly disallowed: R(theta) has det(R) = cos^2 + sin^2 = +1.
 */
export function fitRigid2dKabsch(sourcePts, targetPts) {
  if (!Array.isArray(sourcePts) || !Array.isArray(targetPts) || sourcePts.length !== targetPts.length) {
    throw new Error("Kabsch fit requires paired source and target point arrays of equal length.");
  }
  const n = sourcePts.length;
  if (n < 2) {
    throw new Error("Rigid 2D registration requires at least 2 landmark pairs.");
  }

  let sx = 0;
  let sy = 0;
  let tx = 0;
  let ty = 0;
  for (let i = 0; i < n; i++) {
    sx += sourcePts[i].x;
    sy += sourcePts[i].y;
    tx += targetPts[i].x;
    ty += targetPts[i].y;
  }
  const meanSrc = { x: sx / n, y: sy / n };
  const meanDst = { x: tx / n, y: ty / n };

  // Maximize sum_i q_i · (R(theta) p_i) = C cos(theta) + S sin(theta) with det(R) = +1.
  let cSum = 0;
  let sSum = 0;
  for (let i = 0; i < n; i++) {
    const px = sourcePts[i].x - meanSrc.x;
    const py = sourcePts[i].y - meanSrc.y;
    const qx = targetPts[i].x - meanDst.x;
    const qy = targetPts[i].y - meanDst.y;
    cSum += px * qx + py * qy;
    sSum += px * qy - py * qx;
  }

  const thetaRad = Math.hypot(cSum, sSum) <= EPS ? 0 : wrapAngleRad(Math.atan2(sSum, cSum));
  const cos = Math.cos(thetaRad);
  const sin = Math.sin(thetaRad);
  const det = cos * cos + sin * sin; // Always +1 (no reflection).

  const shiftX = meanDst.x - (cos * meanSrc.x - sin * meanSrc.y);
  const shiftY = meanDst.y - (sin * meanSrc.x + cos * meanSrc.y);

  const apply = (pt) => ({
    x: cos * pt.x - sin * pt.y + shiftX,
    y: sin * pt.x + cos * pt.y + shiftY,
  });

  const perPointResidualsPx = [];
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const mapped = apply(sourcePts[i]);
    const err = dist2d(mapped, targetPts[i]);
    perPointResidualsPx.push(err);
    sumSq += err * err;
  }

  return {
    thetaRad,
    thetaDeg: radToDeg(thetaRad),
    cos,
    sin,
    det,
    txPx: shiftX,
    tyPx: shiftY,
    rmsPx: Math.sqrt(sumSq / n),
    perPointResidualsPx,
    apply,
  };
}

/**
 * Classic Steiner (1953) cranial-base registration: translate T2 Sella onto T1 Sella
 * and rotate T2 S–N ray onto T1 S–N ray (det(R) = +1).
 */
export function fitSnAtSella(scaledT2, landmarksT1) {
  const s1 = validPoint(landmarksT1, "S");
  const n1 = validPoint(landmarksT1, "N");
  const s2 = validPoint(scaledT2, "S");
  const n2 = validPoint(scaledT2, "N");
  if (!s1 || !n1 || !s2 || !n2) {
    throw new Error("S–N at Sella registration requires landmarks S and N on both T1 and T2.");
  }
  const v1 = sub2d(n1, s1);
  const v2 = sub2d(n2, s2);
  if (Math.hypot(v1.x, v1.y) <= EPS || Math.hypot(v2.x, v2.y) <= EPS) {
    throw new Error("Landmarks S and N must be distinct on both T1 and T2.");
  }

  const thetaRad = wrapAngleRad(Math.atan2(v1.y, v1.x) - Math.atan2(v2.y, v2.x));
  const cos = Math.cos(thetaRad);
  const sin = Math.sin(thetaRad);
  const det = cos * cos + sin * sin;
  const shiftX = s1.x - (cos * s2.x - sin * s2.y);
  const shiftY = s1.y - (sin * s2.x + cos * s2.y);

  const apply = (pt) => ({
    x: cos * pt.x - sin * pt.y + shiftX,
    y: sin * pt.x + cos * pt.y + shiftY,
  });

  const errS = dist2d(apply(s2), s1);
  const errN = dist2d(apply(n2), n1);
  return {
    thetaRad,
    thetaDeg: radToDeg(thetaRad),
    cos,
    sin,
    det,
    txPx: shiftX,
    tyPx: shiftY,
    rmsPx: Math.sqrt(0.5 * (errS * errS + errN * errN)),
    perPointResidualsPx: [errS, errN],
    apply,
  };
}

/**
 * Compute 2D rigid registration mapping raw T2 coordinates into T1's coordinate frame.
 * When calibrated across different magnifications, applies isotropic scaleRatio = pxPerMmT1 / pxPerMmT2
 * to T2 coordinates prior to proper rigid alignment (no shear, det(R) = +1).
 */
export function computeRegistration(
  landmarksT1,
  landmarksT2,
  {
    method = "cranial-base-kabsch",
    scaleRatio = 1,
    scaleX = null,
    scaleY = null,
    t1AspectY = 1,
    calibrated = false,
    pxPerMmT1 = null,
    placedT1 = null,
    placedT2 = null,
  } = {},
) {
  const methodDef = METHOD_MAP[method];
  if (!methodDef) {
    throw new Error(`Unsupported registration method: ${method}`);
  }
  const handedness = checkPairHandedness(landmarksT1, landmarksT2, { placedT1, placedT2 });
  if (handedness.status === "opposite") {
    throw buildOppositeHandednessError(handedness, landmarksT1, landmarksT2);
  }
  const safeScale = Number.isFinite(scaleRatio) && scaleRatio > 0 ? scaleRatio : 1;
  const effScaleX = Number.isFinite(scaleX) && scaleX > 0 ? scaleX : safeScale;
  const effScaleY = Number.isFinite(scaleY) && scaleY > 0 ? scaleY : safeScale;
  const effT1AspectY = Number.isFinite(t1AspectY) && t1AspectY > 0 ? t1AspectY : 1;

  // Map T1 and T2 landmarks into isotropic T1 column-equivalent physical pixel space before rigid fit.
  const scaledT1 = {};
  const scaledT2 = {};
  for (const def of LANDMARK_DEFS) {
    const p1 = validPoint(landmarksT1, def.id);
    if (p1) {
      scaledT1[def.id] = { x: p1.x, y: p1.y * effT1AspectY };
    }
    const p2 = validPoint(landmarksT2, def.id);
    if (p2) {
      scaledT2[def.id] = { x: p2.x * effScaleX, y: p2.y * effScaleY };
    }
  }

  let fit;
  let landmarksUsed;
  if (method === "sn-at-sella") {
    landmarksUsed = ["S", "N"];
    fit = fitSnAtSella(scaledT2, scaledT1);
  } else {
    landmarksUsed = [];
    const srcPts = [];
    const dstPts = [];
    for (const id of methodDef.landmarks) {
      const p1 = scaledT1[id];
      const p2 = scaledT2[id];
      if (p1 && p2) {
        landmarksUsed.push(id);
        srcPts.push(p2);
        dstPts.push(p1);
      }
    }
    if (landmarksUsed.length < 2) {
      throw new Error(
        `${methodDef.label} requires at least 2 paired landmarks from [${methodDef.landmarks.join(", ")}].`,
      );
    }
    fit = fitRigid2dKabsch(srcPts, dstPts);
  }

  const applyToT2Point = (pt) => {
    const sx = pt.x * effScaleX;
    const sy = pt.y * effScaleY;
    return {
      x: fit.cos * sx - fit.sin * sy + fit.txPx,
      y: (fit.sin * sx + fit.cos * sy + fit.tyPx) / effT1AspectY,
    };
  };

  const inverseFromT1Point = (pt) => {
    const dx = pt.x - fit.txPx;
    const dy = pt.y * effT1AspectY - fit.tyPx;
    const ux = fit.cos * dx + fit.sin * dy;
    const uy = -fit.sin * dx + fit.cos * dy;
    return {
      x: ux / effScaleX,
      y: uy / effScaleY,
    };
  };

  const registeredT2Landmarks = {};
  for (const def of LANDMARK_DEFS) {
    const pt = validPoint(landmarksT2, def.id);
    if (pt) {
      registeredT2Landmarks[def.id] = applyToT2Point(pt);
    }
  }

  const perLandmarkResiduals = {};
  landmarksUsed.forEach((id, idx) => {
    const errPx = fit.perPointResidualsPx[idx];
    perLandmarkResiduals[id] = {
      px: errPx,
      value: calibrated && pxPerMmT1 ? errPx / pxPerMmT1 : errPx,
      unit: calibrated && pxPerMmT1 ? "mm" : "px",
    };
  });

  const unit = calibrated && pxPerMmT1 ? "mm" : "px";
  const scaleDiv = calibrated && pxPerMmT1 ? pxPerMmT1 : 1;

  return {
    method,
    label: methodDef.label,
    citation: methodDef.citation,
    landmarksUsed,
    scaleRatio: effScaleX,
    scaleX: effScaleX,
    scaleY: effScaleY,
    thetaRad: fit.thetaRad,
    rotationDeg: fit.thetaDeg,
    cos: fit.cos,
    sin: fit.sin,
    det: fit.det,
    txPx: fit.txPx,
    tyPx: fit.tyPx,
    tx: fit.txPx / scaleDiv,
    ty: fit.tyPx / scaleDiv,
    rmsPx: fit.rmsPx,
    rms: fit.rmsPx / scaleDiv,
    unit,
    status: calibrated && pxPerMmT1 ? "calibrated-mm" : "uncalibrated-px",
    perLandmarkResiduals,
    registeredT2Landmarks,
    canvasMatrix: {
      a: effScaleX * fit.cos,
      b: (effScaleX * fit.sin) / effT1AspectY,
      c: -effScaleY * fit.sin,
      d: (effScaleY * fit.cos) / effT1AspectY,
      e: fit.txPx,
      f: fit.tyPx / effT1AspectY,
    },
    applyToT2Point,
    inverseFromT1Point,
  };
}

/**
 * Pancherz (1982) Sagittal Occlusal (SO) Analysis.
 * Constructs the T1 Occlusal Line (OL through T1 U6 and U1) and its perpendicular OLp
 * through T1 Sella (S), rigidly transferred to T2 via the cranial-base registration.
 * Anterior projection along OL from OLp is strictly positive regardless of facing direction.
 */
export function computePancherzAnalysis(
  landmarksT1,
  landmarksT2CranialRegistered,
  { calibrated = false, pxPerMm = null, transferMethod = "cranial-base-kabsch" } = {},
) {
  const s1 = validPoint(landmarksT1, "S");
  const n1 = validPoint(landmarksT1, "N");
  const u6_1 = validPoint(landmarksT1, "U6");
  const u1_1 = validPoint(landmarksT1, "U1");

  const unit = calibrated && Number.isFinite(pxPerMm) && pxPerMm > 0 ? "mm" : "px";
  const status = unit === "mm" ? "calibrated-mm" : "uncalibrated-px";
  const div = unit === "mm" ? pxPerMm : 1;

  if (!s1 || !u6_1 || !u1_1) {
    return {
      available: false,
      unit,
      status,
      transferMethod,
      reason: "Pancherz SO analysis requires T1 landmarks S, U6, and U1 to define OL/OLp.",
      measures: [],
      overjetDecomposition: null,
      molarDecomposition: null,
      grid: null,
    };
  }

  let eOl = unit2d(sub2d(u1_1, u6_1));
  if (!eOl) {
    return {
      available: false,
      unit,
      status,
      transferMethod,
      reason: "T1 landmarks U6 and U1 coincide; Occlusal Line (OL) is undefined.",
      measures: [],
      overjetDecomposition: null,
      molarDecomposition: null,
      grid: null,
    };
  }

  // Orient eOl anteriorly using facing direction (S->N, fallback N.x >= S.x).
  const facingSign = detectFacingSign(landmarksT1);
  if (n1) {
    if (dot2d(eOl, sub2d(n1, s1)) < 0) {
      eOl = { x: -eOl.x, y: -eOl.y };
    }
  } else if (eOl.x * facingSign < 0) {
    eOl = { x: -eOl.x, y: -eOl.y };
  }

  // Inferior unit normal perpendicular to OL (+y downward in image coords).
  let eOlp = { x: -eOl.y, y: eOl.x };
  if (eOlp.y < 0) {
    eOlp = { x: -eOlp.x, y: -eOlp.y };
  }

  const projPx = (pt) => {
    if (!pt) return null;
    return dot2d(sub2d(pt, s1), eOl);
  };

  const p1 = (id) => projPx(validPoint(landmarksT1, id));
  const p2 = (id) => projPx(validPoint(landmarksT2CranialRegistered, id));

  const a1 = p1("A");
  const a2 = p2("A");
  const pg1 = p1("Pg");
  const pg2 = p2("Pg");
  const u1_1p = p1("U1");
  const u1_2p = p2("U1");
  const l1_1p = p1("L1");
  const l1_2p = p2("L1");
  const u6_1p = p1("U6");
  const u6_2p = p2("U6");
  const l6_1p = p1("L6");
  const l6_2p = p2("L6");

  const makeRow = (id, label, category, v1Px, v2Px) => {
    const ok = Number.isFinite(v1Px) && Number.isFinite(v2Px);
    const dPx = ok ? v2Px - v1Px : null;
    return {
      id,
      label,
      category,
      t1Px: Number.isFinite(v1Px) ? v1Px : null,
      t2Px: Number.isFinite(v2Px) ? v2Px : null,
      deltaPx: dPx,
      t1: Number.isFinite(v1Px) ? v1Px / div : null,
      t2: Number.isFinite(v2Px) ? v2Px / div : null,
      delta: ok ? dPx / div : null,
      unit,
      status: ok ? status : "missing-landmarks",
      citation: "Pancherz (1982)",
    };
  };

  const subOpt = (x, y) => (Number.isFinite(x) && Number.isFinite(y) ? x - y : null);

  const measures = [
    makeRow("a_olp", "Maxillary base (A/OLp)", "Skeletal", a1, a2),
    makeRow("pg_olp", "Mandibular base (Pg/OLp)", "Skeletal", pg1, pg2),
    makeRow(
      "jaw_base_discrepancy",
      "Jaw base discrepancy ((A−Pg)/OLp)",
      "Skeletal",
      subOpt(a1, pg1),
      subOpt(a2, pg2),
    ),
    makeRow("u1_olp", "Maxillary incisor (U1/OLp)", "Dental", u1_1p, u1_2p),
    makeRow("l1_olp", "Mandibular incisor (L1/OLp)", "Dental", l1_1p, l1_2p),
    makeRow("overjet", "Overjet ((U1−L1)/OLp)", "Occlusal", subOpt(u1_1p, l1_1p), subOpt(u1_2p, l1_2p)),
    makeRow("u6_olp", "Maxillary molar (U6/OLp)", "Dental", u6_1p, u6_2p),
    makeRow("l6_olp", "Mandibular molar (L6/OLp)", "Dental", l6_1p, l6_2p),
    makeRow(
      "molar_relation",
      "Molar relation ((U6−L6)/OLp)",
      "Occlusal",
      subOpt(u6_1p, l6_1p),
      subOpt(u6_2p, l6_2p),
    ),
    makeRow(
      "u1_within_maxilla",
      "Maxillary incisor within maxilla ((U1−A)/OLp)",
      "Dental within jaw",
      subOpt(u1_1p, a1),
      subOpt(u1_2p, a2),
    ),
    makeRow(
      "l1_within_mandible",
      "Mandibular incisor within mandible ((L1−Pg)/OLp)",
      "Dental within jaw",
      subOpt(l1_1p, pg1),
      subOpt(l1_2p, pg2),
    ),
    makeRow(
      "u6_within_maxilla",
      "Maxillary molar within maxilla ((U6−A)/OLp)",
      "Dental within jaw",
      subOpt(u6_1p, a1),
      subOpt(u6_2p, a2),
    ),
    makeRow(
      "l6_within_mandible",
      "Mandibular molar within mandible ((L6−Pg)/OLp)",
      "Dental within jaw",
      subOpt(l6_1p, pg1),
      subOpt(l6_2p, pg2),
    ),
  ];

  const byId = Object.fromEntries(measures.map((m) => [m.id, m]));

  const buildDecomposition = (totalId, upperWithinId, lowerWithinId) => {
    const total = byId[totalId]?.delta;
    const skeletal = byId.jaw_base_discrepancy?.delta;
    const upperWithin = byId[upperWithinId]?.delta;
    const lowerWithin = byId[lowerWithinId]?.delta;
    if (
      !Number.isFinite(total) ||
      !Number.isFinite(skeletal) ||
      !Number.isFinite(upperWithin) ||
      !Number.isFinite(lowerWithin)
    ) {
      return null;
    }
    const dental = upperWithin - lowerWithin;
    const sum = skeletal + dental;
    const absTotal = Math.abs(total);
    return {
      totalDelta: total,
      skeletalDelta: skeletal,
      dentalDelta: dental,
      upperWithinJawDelta: upperWithin,
      lowerWithinJawDelta: lowerWithin,
      sumDelta: sum,
      identityResidual: total - sum,
      skeletalSharePercent: absTotal > 1e-6 ? (skeletal / total) * 100 : null,
      dentalSharePercent: absTotal > 1e-6 ? (dental / total) * 100 : null,
      unit,
      status,
    };
  };

  return {
    available: true,
    unit,
    status,
    transferMethod,
    grid: {
      originS: s1,
      olPointU6: u6_1,
      olPointU1: u1_1,
      eOl,
      eOlp,
    },
    measures,
    byId,
    overjetDecomposition: buildDecomposition("overjet", "u1_within_maxilla", "l1_within_mandible"),
    molarDecomposition: buildDecomposition("molar_relation", "u6_within_maxilla", "l6_within_mandible"),
  };
}

/**
 * Standard cephalometric angular measurements for one timepoint (all facing-direction
 * and rigid-motion invariant).
 */
export function computeSingleTimepointAngles(landmarks) {
  const pt = (id) => validPoint(landmarks, id);
  const s = pt("S");
  const n = pt("N");
  const a = pt("A");
  const b = pt("B");
  const go = pt("Go");
  const me = pt("Me");
  const u1 = pt("U1");
  const u1a = pt("U1a");
  const l1 = pt("L1");
  const l1a = pt("L1a");

  const sna = s && n && a ? angle3PointsDeg(s, n, a) : null;
  const snb = s && n && b ? angle3PointsDeg(s, n, b) : null;
  const anb = Number.isFinite(sna) && Number.isFinite(snb) ? sna - snb : null;
  const sn_gome = s && n && go && me ? vectorAngleDeg(s, n, go, me) : null;
  // Posterior-inferior angle between U1 long axis (U1a -> U1) and posterior SN ray (N -> S).
  const u1_sn = u1a && u1 && n && s ? vectorAngleDeg(u1a, u1, n, s) : null;
  // Posterior-superior angle between L1 long axis (L1a -> L1) and posterior MP ray (Me -> Go).
  const impa = l1a && l1 && me && go ? vectorAngleDeg(l1a, l1, me, go) : null;

  return { sna, snb, anb, sn_gome, u1_sn, impa };
}

const ANGULAR_SPECS = Object.freeze([
  Object.freeze({ id: "sna", label: "SNA", citation: "Steiner (1953)" }),
  Object.freeze({ id: "snb", label: "SNB", citation: "Steiner (1953)" }),
  Object.freeze({ id: "anb", label: "ANB (SNA − SNB)", citation: "Steiner (1953)" }),
  Object.freeze({ id: "sn_gome", label: "SN–GoMe", citation: "Steiner (1953)" }),
  Object.freeze({ id: "u1_sn", label: "U1–SN", citation: "Steiner (1953)" }),
  Object.freeze({ id: "impa", label: "IMPA (L1–GoMe)", citation: "Tweed (1946)" }),
]);

/**
 * Compute T1, T2, and Δ (T2 − T1) for standard cephalometric angles.
 */
export function computeAngularDeltas(landmarksT1, landmarksT2) {
  const a1 = computeSingleTimepointAngles(landmarksT1);
  const a2 = computeSingleTimepointAngles(landmarksT2);
  return ANGULAR_SPECS.map((spec) => {
    const t1Deg = a1[spec.id];
    const t2Deg = a2[spec.id];
    const ok = Number.isFinite(t1Deg) && Number.isFinite(t2Deg);
    return {
      id: spec.id,
      label: spec.label,
      t1Deg: Number.isFinite(t1Deg) ? t1Deg : null,
      t2Deg: Number.isFinite(t2Deg) ? t2Deg : null,
      deltaDeg: ok ? t2Deg - t1Deg : null,
      unit: "deg",
      status: ok ? "measured" : "missing-landmarks",
      citation: spec.citation,
    };
  });
}

/**
 * Compute per-landmark 2D displacement vectors (Δanterior, Δinferior, magnitude)
 * from T1 to registered T2 in T1's anatomical orientation.
 */
export function computeLandmarkDisplacements(
  landmarksT1,
  landmarksT2Registered,
  { calibrated = false, pxPerMm = null, facingSign = 1, t1AspectY = 1 } = {},
) {
  const unit = calibrated && Number.isFinite(pxPerMm) && pxPerMm > 0 ? "mm" : "px";
  const status = unit === "mm" ? "calibrated-mm" : "uncalibrated-px";
  const div = unit === "mm" ? pxPerMm : 1;
  const effAspectY = Number.isFinite(t1AspectY) && t1AspectY > 0 ? t1AspectY : 1;

  return LANDMARK_DEFS.map((def) => {
    const p1 = validPoint(landmarksT1, def.id);
    const p2 = validPoint(landmarksT2Registered, def.id);
    if (!p1 || !p2) {
      return {
        id: def.id,
        name: def.name,
        group: def.group,
        t1Px: p1,
        t2RegPx: p2,
        deltaAnteriorPx: null,
        deltaInferiorPx: null,
        magnitudePx: null,
        deltaAnterior: null,
        deltaInferior: null,
        magnitude: null,
        unit,
        status: "missing-landmarks",
      };
    }
    const deltaAnteriorPx = facingSign * (p2.x - p1.x);
    const deltaInferiorPx = p2.y - p1.y;
    const magnitudePx = Math.hypot(deltaAnteriorPx, deltaInferiorPx);
    const physAnterior = deltaAnteriorPx;
    const physInferior = deltaInferiorPx * effAspectY;
    const physMagnitude = Math.hypot(physAnterior, physInferior);
    return {
      id: def.id,
      name: def.name,
      group: def.group,
      t1Px: p1,
      t2RegPx: p2,
      deltaAnteriorPx,
      deltaInferiorPx,
      magnitudePx,
      deltaAnterior: physAnterior / div,
      deltaInferior: physInferior / div,
      magnitude: physMagnitude / div,
      unit,
      status,
    };
  });
}

/**
 * Full longitudinal cephalometric superimposition analysis pipeline.
 */
export function computeSuperimposition({
  landmarksT1,
  landmarksT2,
  method = "cranial-base-kabsch",
  calibrationT1 = null,
  calibrationT2 = null,
  imageSizeT1 = null,
  imageSizeT2 = null,
  placedT1 = null,
  placedT2 = null,
}) {
  const handedness = checkPairHandedness(landmarksT1, landmarksT2, { placedT1, placedT2 });
  if (handedness.status === "opposite") {
    throw buildOppositeHandednessError(handedness, landmarksT1, landmarksT2);
  }

  const facingT1 = detectFacingSignStrict(landmarksT1);
  const facingT2 = detectFacingSignStrict(landmarksT2);
  const pairCal = resolvePairCalibration(calibrationT1, calibrationT2);
  const warnings = [];
  if (pairCal.anisotropicWarning) warnings.push(pairCal.anisotropicWarning);
  if (pairCal.warning) warnings.push(pairCal.warning);

  // When neither side is calibrated, prefer S-N pixel length once S and N are present
  // (so cropping T2 at the same physical scale does not trigger a false alarm), falling back
  // to image dimensions only when S or N is missing.
  const SN_SCALE_WARN_THRESHOLD = 0.07;
  const DIM_SCALE_WARN_THRESHOLD = 0.1;
  if (!pairCal.calibrated && !pairCal.warning) {
    const set1 = placedT1 ? (placedT1 instanceof Set ? placedT1 : new Set(placedT1)) : null;
    const set2 = placedT2 ? (placedT2 instanceof Set ? placedT2 : new Set(placedT2)) : null;
    const snPlacedBoth =
      (!set1 || (set1.has("S") && set1.has("N")))
      && (!set2 || (set2.has("S") && set2.has("N")));
    const s1 = validPoint(landmarksT1, "S");
    const n1 = validPoint(landmarksT1, "N");
    const s2 = validPoint(landmarksT2, "S");
    const n2 = validPoint(landmarksT2, "N");
    const sn1 = s1 && n1 ? dist2d(s1, n1) : null;
    const sn2 = s2 && n2 ? dist2d(s2, n2) : null;
    const hasSn = Boolean(snPlacedBoth && sn1 && sn2 && sn1 > 1e-3 && sn2 > 1e-3);
    if (hasSn) {
      const snDiff = Math.abs(sn1 - sn2) / Math.max(sn1, sn2);
      if (snDiff > SN_SCALE_WARN_THRESHOLD) {
        warnings.push(
          `Uncalibrated T1 and T2 may differ in scale (S–N lengths ${sn1.toFixed(1)} vs ${sn2.toFixed(1)} px, ${(sn2 / sn1).toFixed(2)}×); this can reflect magnification/resolution differences or cranial-base growth. Enter px/mm for both T1 and T2 to calibrate physical scale.`,
        );
      }
    } else {
      const hasSizes =
        Number.isFinite(imageSizeT1?.width) && imageSizeT1.width > 0
        && Number.isFinite(imageSizeT1?.height) && imageSizeT1.height > 0
        && Number.isFinite(imageSizeT2?.width) && imageSizeT2.width > 0
        && Number.isFinite(imageSizeT2?.height) && imageSizeT2.height > 0;
      const dimDiff = hasSizes
        ? Math.max(
            Math.abs(imageSizeT1.width - imageSizeT2.width) / Math.max(imageSizeT1.width, imageSizeT2.width),
            Math.abs(imageSizeT1.height - imageSizeT2.height) / Math.max(imageSizeT1.height, imageSizeT2.height),
          )
        : 0;
      if (hasSizes && dimDiff > DIM_SCALE_WARN_THRESHOLD) {
        warnings.push(
          `Uncalibrated T1 and T2 may differ in scale (image sizes ${imageSizeT1.width}×${imageSizeT1.height} vs ${imageSizeT2.width}×${imageSizeT2.height} px); enter px/mm for both T1 and T2 to calibrate physical scale.`,
        );
      }
    }
  }

  const facingSign = facingT1 ?? 1;
  const facing = facingSign >= 0 ? "right" : "left";

  const regOpts = {
    method,
    scaleRatio: pairCal.scaleRatio,
    scaleX: pairCal.scaleX,
    scaleY: pairCal.scaleY,
    t1AspectY: pairCal.t1AspectY,
    calibrated: pairCal.calibrated,
    pxPerMmT1: pairCal.pxPerMmT1,
    placedT1,
    placedT2,
  };
  const registration = computeRegistration(landmarksT1, landmarksT2, regOpts);

  if (handedness.status === "indeterminate") {
    const oppositeX = facingT1 !== null && facingT2 !== null && facingT1 !== facingT2;
    if (oppositeX || Math.abs(registration.rotationDeg) > 90) {
      warnings.push(
        `Could not verify radiograph facing handedness (no third non-collinear landmark off the reference axis; rotation ${registration.rotationDeg.toFixed(1)}°). Verify that Follow-up T2 is not horizontally mirrored before interpreting results.`,
      );
    }
  }

  // Pancherz (1982) OL/OLp reference grid is always transferred via cranial-base registration.
  let cranialBaseRegistration;
  if (method === "cranial-base-kabsch" || method === "sn-at-sella") {
    cranialBaseRegistration = registration;
  } else {
    try {
      cranialBaseRegistration = computeRegistration(landmarksT1, landmarksT2, {
        ...regOpts,
        method: "cranial-base-kabsch",
      });
    } catch {
      cranialBaseRegistration = registration;
      warnings.push(
        "Cranial-base landmarks incomplete; Pancherz OL/OLp transferred using active registration.",
      );
    }
  }

  const evalT1 = scaleLandmarksY(landmarksT1, pairCal.t1AspectY);
  const evalT2 = scaleLandmarksY(landmarksT2, pairCal.t2AspectY);
  const evalT2CranialReg = scaleLandmarksY(
    cranialBaseRegistration.registeredT2Landmarks,
    pairCal.t1AspectY,
  );

  const pancherz = computePancherzAnalysis(evalT1, evalT2CranialReg, {
    calibrated: pairCal.calibrated,
    pxPerMm: pairCal.pxPerMmT1,
    transferMethod: cranialBaseRegistration.method,
  });
  if (!pancherz.available && pancherz.reason) {
    warnings.push(pancherz.reason);
  }

  const angularDeltas = computeAngularDeltas(evalT1, evalT2);
  const landmarkDisplacements = computeLandmarkDisplacements(
    landmarksT1,
    registration.registeredT2Landmarks,
    {
      calibrated: pairCal.calibrated,
      pxPerMm: pairCal.pxPerMmT1,
      facingSign,
      t1AspectY: pairCal.t1AspectY,
    },
  );

  return {
    method: registration.method,
    methodLabel: registration.label,
    calibrated: pairCal.calibrated,
    unit: pairCal.unit,
    status: pairCal.status,
    facing,
    facingSign,
    calibration: pairCal,
    registration,
    cranialBaseRegistration,
    pancherz,
    angularDeltas,
    landmarkDisplacements,
    warnings,
    disclaimer: DENTAL_DISCLAIMER,
  };
}
