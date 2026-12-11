// Pure soft-tissue lateral profile geometry and orthodontic analysis engine.
// Implements:
//   - Ricketts E-line (1968): Pn–Pg'
//   - Steiner S-line (1960): midpoint(Sn, Pn)–Pg'
//   - Holdaway Soft-Tissue Analysis (1983): H-line (Ls–Pg'), H-angle, Li–H,
//     superior & inferior sulcus depths, soft-tissue facial angle (FH to N'–Pg')
//   - Merrifield Profile Line & Z-angle (1966): Pg' to more protrusive lip (Ls vs Li),
//     inner inferior angle with Frankfort Horizontal (Po–Or)
//   - Facial profile angles & vertical proportions: nasolabial, mentolabial,
//     soft-tissue facial convexity (inner G'–Sn–Pg'), middle/lower facial height ratio,
//     upper/lower third ratio of the lower face.
//
// Invariants:
// - Auto-detects patient facing direction ('right' | 'left') with exact left-right
//   mirror invariance for all signed lip/sulcus distances, angles, ratios, and
//   Merrifield tangent lip selection.
// - Preserves spatial calibration provenance: when uncalibrated, angles and ratios
//   compute normally while linear measures stay in pixels (`status: 'uncalibrated-px'`)
//   with millimetre norms suppressed.

import {
  calibrationFromPixelsPerMm,
  calibrationFromRuler,
  isCalibrated,
  pxToMm,
  uncalibrated,
} from "@neurodesk/dental-core/calibration";
import {
  angle3PointsDeg,
  dist2d,
  midpoint2d,
  vectorAngleDeg,
} from "@neurodesk/dental-core/geometry2d";
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import {
  LANDMARK_DEFS,
  LANDMARK_IDS,
  SKELETAL_IDS,
  SOFT_TISSUE_CHAIN_IDS,
  SOFT_TISSUE_IDS,
} from "../config.js";

const EPS = 1e-9;

function validPoint(landmarks, id) {
  const pt = landmarks?.[id];
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  return pt;
}

/**
 * Detect whether the lateral profile faces right (+1) or left (-1).
 * Uses Pn vs Np (fallback Pn vs Sn, then Or vs Po).
 */
export function detectFacing(landmarks) {
  const pn = validPoint(landmarks, "Pn");
  const np = validPoint(landmarks, "Np");
  if (pn && np && Math.abs(pn.x - np.x) > 1e-6) {
    const sign = pn.x >= np.x ? 1 : -1;
    return { facing: sign === 1 ? "right" : "left", sign };
  }
  const sn = validPoint(landmarks, "Sn");
  if (pn && sn && Math.abs(pn.x - sn.x) > 1e-6) {
    const sign = pn.x >= sn.x ? 1 : -1;
    return { facing: sign === 1 ? "right" : "left", sign };
  }
  const po = validPoint(landmarks, "Po");
  const or = validPoint(landmarks, "Or");
  if (po && or && Math.abs(or.x - po.x) > 1e-6) {
    const sign = or.x >= po.x ? 1 : -1;
    return { facing: sign === 1 ? "right" : "left", sign };
  }
  return { facing: "right", sign: 1 };
}

/**
 * Signed perpendicular distance in pixels from `point` to the profile line passing
 * through `top` (superior) and `bottom` (inferior).
 * Positive (+) = anterior / protrusive; Negative (-) = posterior / retrusive,
 * identically whether the patient faces right (+1) or left (-1).
 */
export function anteriorSignedDistancePx(point, top, bottom, facingSign = 1) {
  if (!point || !top || !bottom) return null;
  const a = top.y <= bottom.y ? top : bottom;
  const b = top.y <= bottom.y ? bottom : top;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (len <= EPS) return null;
  return (facingSign * ((point.x - a.x) * dy - (point.y - a.y) * dx)) / len;
}

/**
 * Select the Merrifield (1966) tangent lip ('Ls' | 'Li'): strictly whichever lip
 * is more protrusive relative to soft-tissue Pogonion (Pg'), forming the greater
 * anterior projection from Pg' toward the anterior direction (and smaller inner
 * inferior angle with Frankfort Horizontal).
 */
export function selectMerrifieldTangentLip(landmarks, facingSign = 1) {
  const pgp = validPoint(landmarks, "Pgp");
  const ls = validPoint(landmarks, "Ls");
  const li = validPoint(landmarks, "Li");
  if (!pgp || (!ls && !li)) return null;
  if (ls && !li) return { lipId: "Ls", point: ls };
  if (li && !ls) return { lipId: "Li", point: li };

  const liRelativeToHLine = anteriorSignedDistancePx(li, ls, pgp, facingSign);
  if (liRelativeToHLine === null) {
    return { lipId: "Li", point: li };
  }
  if (liRelativeToHLine > EPS) {
    return { lipId: "Li", point: li };
  }
  return { lipId: "Ls", point: ls };
}

/**
 * Resolve spatial calibration provenance from explicit 2-point ruler, manual px/mm,
 * DICOM header metadata, or uncalibrated fallback.
 */
export function resolveCalibration({
  pixelsPerMm = 0,
  rulerP1 = null,
  rulerP2 = null,
  knownMm = 0,
  dicomCalibration = null,
} = {}) {
  if (rulerP1 && rulerP2 && Number.isFinite(knownMm) && knownMm > 0) {
    return calibrationFromRuler(rulerP1, rulerP2, knownMm, {
      kind: "ruler",
      plane: "calibration bar plane",
      label: "2-point calibration ruler",
    });
  }
  if (Number.isFinite(pixelsPerMm) && pixelsPerMm > 0) {
    return calibrationFromPixelsPerMm(pixelsPerMm, {
      plane: "image plane",
      note: `Manual scale (${pixelsPerMm} px/mm)`,
    });
  }
  if (dicomCalibration && isCalibrated(dicomCalibration)) {
    return dicomCalibration;
  }
  return uncalibrated("Uncalibrated image; linear distances remain in pixels (px).");
}

function calibratedLinear(rawPx, calibration) {
  if (!Number.isFinite(rawPx)) return null;
  if (isCalibrated(calibration)) {
    return { value: pxToMm(rawPx, calibration), valuePx: rawPx, unit: "mm" };
  }
  return { value: rawPx, valuePx: rawPx, unit: "px" };
}

/**
 * All 15 soft-tissue profile measurement specifications.
 */
export const SOFT_PROFILE_MEASURE_SPECS = Object.freeze([
  // 1. Ricketts E-line (1968)
  {
    id: "e_line_ls",
    label: "Upper lip to Ricketts E-line (Ls to Pn–Pg')",
    group: "Ricketts E-line",
    unit: "mm",
    norm: -4.0,
    sd: 2.0,
    requiresCalibrationForNorm: true,
    citation: "Ricketts (1968)",
    compute(landmarks, calibration, ctx) {
      const ls = validPoint(landmarks, "Ls");
      const pn = validPoint(landmarks, "Pn");
      const pgp = validPoint(landmarks, "Pgp");
      if (!ls || !pn || !pgp) return null;
      return calibratedLinear(anteriorSignedDistancePx(ls, pn, pgp, ctx.facingSign), calibration);
    },
  },
  {
    id: "e_line_li",
    label: "Lower lip to Ricketts E-line (Li to Pn–Pg')",
    group: "Ricketts E-line",
    unit: "mm",
    norm: -2.0,
    sd: 2.0,
    requiresCalibrationForNorm: true,
    citation: "Ricketts (1968)",
    compute(landmarks, calibration, ctx) {
      const li = validPoint(landmarks, "Li");
      const pn = validPoint(landmarks, "Pn");
      const pgp = validPoint(landmarks, "Pgp");
      if (!li || !pn || !pgp) return null;
      return calibratedLinear(anteriorSignedDistancePx(li, pn, pgp, ctx.facingSign), calibration);
    },
  },

  // 2. Steiner S-line (1960; approximated via Sn–Pn chord midpoint)
  {
    id: "s_line_ls",
    label: "Upper lip to Steiner S-line (Ls to Sn–Pn midpoint–Pg')",
    group: "Steiner S-line",
    unit: "mm",
    norm: 0.0,
    sd: 2.0,
    requiresCalibrationForNorm: true,
    citation: "Steiner (1960; Sn–Pn midpoint approx.)",
    compute(landmarks, calibration, ctx) {
      const ls = validPoint(landmarks, "Ls");
      const pn = validPoint(landmarks, "Pn");
      const sn = validPoint(landmarks, "Sn");
      const pgp = validPoint(landmarks, "Pgp");
      if (!ls || !pn || !sn || !pgp) return null;
      const sMid = midpoint2d(sn, pn);
      return calibratedLinear(anteriorSignedDistancePx(ls, sMid, pgp, ctx.facingSign), calibration);
    },
  },
  {
    id: "s_line_li",
    label: "Lower lip to Steiner S-line (Li to Sn–Pn midpoint–Pg')",
    group: "Steiner S-line",
    unit: "mm",
    norm: 0.0,
    sd: 2.0,
    requiresCalibrationForNorm: true,
    citation: "Steiner (1960; Sn–Pn midpoint approx.)",
    compute(landmarks, calibration, ctx) {
      const li = validPoint(landmarks, "Li");
      const pn = validPoint(landmarks, "Pn");
      const sn = validPoint(landmarks, "Sn");
      const pgp = validPoint(landmarks, "Pgp");
      if (!li || !pn || !sn || !pgp) return null;
      const sMid = midpoint2d(sn, pn);
      return calibratedLinear(anteriorSignedDistancePx(li, sMid, pgp, ctx.facingSign), calibration);
    },
  },

  // 3. Holdaway Soft-Tissue Analysis (1983)
  {
    id: "h_angle",
    label: "Holdaway H-angle (N'–Pg' to Ls–Pg')",
    group: "Holdaway",
    unit: "deg",
    norm: 10.0,
    sd: 3.0,
    requiresCalibrationForNorm: false,
    citation: "Holdaway (1983)",
    compute(landmarks, _calibration, ctx) {
      const np = validPoint(landmarks, "Np");
      const pgp = validPoint(landmarks, "Pgp");
      const ls = validPoint(landmarks, "Ls");
      if (!np || !pgp || !ls) return null;
      const rawDeg = angle3PointsDeg(np, pgp, ls);
      const lsRel = anteriorSignedDistancePx(ls, np, pgp, ctx.facingSign);
      if (rawDeg === null || lsRel === null) return null;
      const signedDeg = lsRel >= -EPS ? rawDeg : -rawDeg;
      return { value: signedDeg, unit: "deg" };
    },
  },
  {
    id: "h_line_li",
    label: "Lower lip to H-line (Li to Ls–Pg')",
    group: "Holdaway",
    unit: "mm",
    norm: 0.5,
    sd: 0.75,
    requiresCalibrationForNorm: true,
    citation: "Holdaway (1983)",
    compute(landmarks, calibration, ctx) {
      const li = validPoint(landmarks, "Li");
      const ls = validPoint(landmarks, "Ls");
      const pgp = validPoint(landmarks, "Pgp");
      if (!li || !ls || !pgp) return null;
      return calibratedLinear(anteriorSignedDistancePx(li, ls, pgp, ctx.facingSign), calibration);
    },
  },
  {
    id: "superior_sulcus_depth",
    label: "Superior sulcus depth (A' posterior to FH-perp through Ls)",
    group: "Holdaway",
    unit: "mm",
    norm: 3.0,
    sd: 1.0,
    requiresCalibrationForNorm: true,
    optionalSkeletal: true,
    citation: "Holdaway (1983)",
    compute(landmarks, calibration) {
      const ap = validPoint(landmarks, "Ap");
      const ls = validPoint(landmarks, "Ls");
      const po = validPoint(landmarks, "Po");
      const or = validPoint(landmarks, "Or");
      if (!ap || !ls || !po || !or) return null;
      const fhDx = or.x - po.x;
      const fhDy = or.y - po.y;
      const fhLen = Math.hypot(fhDx, fhDy);
      if (fhLen <= EPS) return null;
      const posteriorPx = ((ls.x - ap.x) * fhDx + (ls.y - ap.y) * fhDy) / fhLen;
      return calibratedLinear(posteriorPx, calibration);
    },
  },
  {
    id: "inferior_sulcus_depth",
    label: "Inferior sulcus to H-line (B' posterior to H-line)",
    group: "Holdaway",
    unit: "mm",
    norm: 5.0,
    sd: 2.0,
    requiresCalibrationForNorm: true,
    citation: "Holdaway (1983)",
    compute(landmarks, calibration, ctx) {
      const bp = validPoint(landmarks, "Bp");
      const ls = validPoint(landmarks, "Ls");
      const pgp = validPoint(landmarks, "Pgp");
      if (!bp || !ls || !pgp) return null;
      const antPx = anteriorSignedDistancePx(bp, ls, pgp, ctx.facingSign);
      if (antPx === null) return null;
      return calibratedLinear(-antPx, calibration);
    },
  },
  {
    id: "soft_tissue_facial_angle",
    label: "Soft-tissue facial angle (FH to N'–Pg')",
    group: "Holdaway",
    unit: "deg",
    norm: 91.0,
    sd: 7.0,
    requiresCalibrationForNorm: false,
    optionalSkeletal: true,
    citation: "Holdaway (1983)",
    compute(landmarks) {
      const po = validPoint(landmarks, "Po");
      const or = validPoint(landmarks, "Or");
      const np = validPoint(landmarks, "Np");
      const pgp = validPoint(landmarks, "Pgp");
      if (!po || !or || !np || !pgp) return null;
      const deg = vectorAngleDeg(or, po, np, pgp);
      return deg === null ? null : { value: deg, unit: "deg" };
    },
  },

  // 4. Merrifield Profile Line & Z-angle (1966)
  {
    id: "z_angle",
    label: "Merrifield Z-angle (FH to Profile Line)",
    group: "Merrifield",
    unit: "deg",
    norm: 80.0,
    sd: 5.0,
    requiresCalibrationForNorm: false,
    optionalSkeletal: true,
    citation: "Merrifield (1966)",
    compute(landmarks, _calibration, ctx) {
      const po = validPoint(landmarks, "Po");
      const or = validPoint(landmarks, "Or");
      const pgp = validPoint(landmarks, "Pgp");
      if (!po || !or || !pgp || !ctx.merrifieldTangent) return null;
      const deg = vectorAngleDeg(or, po, ctx.merrifieldTangent.point, pgp);
      return deg === null ? null : { value: deg, unit: "deg" };
    },
  },

  // 5. Facial Profile Angles & Vertical Proportions
  {
    id: "nasolabial_angle",
    label: "Nasolabial angle (Cm–Sn–Ls)",
    group: "Profile angles",
    unit: "deg",
    norm: 100.0,
    sd: 10.0,
    requiresCalibrationForNorm: false,
    citation: "Soft-tissue profile norm",
    compute(landmarks) {
      const cm = validPoint(landmarks, "Cm");
      const sn = validPoint(landmarks, "Sn");
      const ls = validPoint(landmarks, "Ls");
      if (!cm || !sn || !ls) return null;
      const deg = angle3PointsDeg(cm, sn, ls);
      return deg === null ? null : { value: deg, unit: "deg" };
    },
  },
  {
    id: "mentolabial_angle",
    label: "Mentolabial angle (Li–B'–Pg')",
    group: "Profile angles",
    unit: "deg",
    norm: 125.0,
    sd: 15.0,
    requiresCalibrationForNorm: false,
    citation: "Soft-tissue profile norm",
    compute(landmarks) {
      const li = validPoint(landmarks, "Li");
      const bp = validPoint(landmarks, "Bp");
      const pgp = validPoint(landmarks, "Pgp");
      if (!li || !bp || !pgp) return null;
      const deg = angle3PointsDeg(li, bp, pgp);
      return deg === null ? null : { value: deg, unit: "deg" };
    },
  },
  {
    id: "facial_convexity",
    label: "Soft-tissue facial convexity (inner angle G'–Sn–Pg')",
    group: "Profile angles",
    unit: "deg",
    norm: 168.0,
    sd: 4.0,
    requiresCalibrationForNorm: false,
    citation: "Soft-tissue profile norm",
    compute(landmarks) {
      const gp = validPoint(landmarks, "Gp");
      const sn = validPoint(landmarks, "Sn");
      const pgp = validPoint(landmarks, "Pgp");
      if (!gp || !sn || !pgp) return null;
      const deg = angle3PointsDeg(gp, sn, pgp);
      return deg === null ? null : { value: deg, unit: "deg" };
    },
  },
  {
    id: "mid_lower_face_ratio",
    label: "Middle-to-lower facial height ratio (G'–Sn / Sn–Me')",
    group: "Vertical proportions",
    unit: "ratio",
    norm: 1.0,
    sd: 0.1,
    requiresCalibrationForNorm: false,
    citation: "Facial thirds proportion",
    compute(landmarks) {
      const gp = validPoint(landmarks, "Gp");
      const sn = validPoint(landmarks, "Sn");
      const mep = validPoint(landmarks, "Mep");
      if (!gp || !sn || !mep) return null;
      const den = dist2d(sn, mep);
      if (den <= EPS) return null;
      return { value: dist2d(gp, sn) / den, unit: "ratio" };
    },
  },
  {
    id: "lower_face_thirds_ratio",
    label: "Upper-to-lower-third ratio of lower face (Sn–Stms / Stms–Me')",
    group: "Vertical proportions",
    unit: "ratio",
    norm: 0.5,
    sd: 0.08,
    requiresCalibrationForNorm: false,
    citation: "Facial thirds proportion",
    compute(landmarks) {
      const sn = validPoint(landmarks, "Sn");
      const stms = validPoint(landmarks, "Stms");
      const mep = validPoint(landmarks, "Mep");
      if (!sn || !stms || !mep) return null;
      const den = dist2d(stms, mep);
      if (den <= EPS) return null;
      return { value: dist2d(sn, stms) / den, unit: "ratio" };
    },
  },
]);

function evaluateSpec(spec, landmarks, calibration, ctx) {
  const suppressMmNorm = Boolean(spec.requiresCalibrationForNorm && !isCalibrated(calibration));
  const base = {
    id: spec.id,
    label: spec.label,
    group: spec.group,
    unit: suppressMmNorm ? "px" : spec.unit,
    norm: suppressMmNorm ? null : (spec.norm ?? null),
    sd: suppressMmNorm ? null : (spec.sd ?? null),
    citation: spec.citation || null,
    value: null,
    valuePx: null,
    zScore: null,
    status: "missing-landmarks",
  };

  const computed = spec.compute(landmarks, calibration, ctx);
  if (!computed || !Number.isFinite(computed.value)) {
    return base;
  }

  const unit = computed.unit ?? spec.unit;
  const raw = computed.value;
  const rawPx = computed.valuePx ?? null;

  if (spec.requiresCalibrationForNorm && unit === "px") {
    return {
      ...base,
      unit: "px",
      norm: null,
      sd: null,
      value: raw,
      valuePx: rawPx,
      zScore: null,
      status: "uncalibrated-px",
    };
  }

  let zScore = null;
  let status = "measured";
  if (
    spec.norm !== null &&
    spec.norm !== undefined &&
    spec.sd !== null &&
    spec.sd !== undefined &&
    spec.sd > 0
  ) {
    zScore = (raw - spec.norm) / spec.sd;
    if (Math.abs(zScore) <= 1) status = "within-1sd";
    else if (Math.abs(zScore) <= 2) status = "within-2sd";
    else status = zScore > 0 ? "above-2sd" : "below-2sd";
  }

  return {
    ...base,
    unit,
    value: raw,
    valuePx: rawPx,
    zScore,
    status,
  };
}

/**
 * Compute full soft-tissue profile analysis from placed landmarks and spatial calibration.
 */
export function computeSoftProfileAnalysis(landmarks, calibration = uncalibrated()) {
  const calibrated = isCalibrated(calibration);
  const { facing, sign: facingSign } = detectFacing(landmarks);
  const merrifieldTangent = selectMerrifieldTangentLip(landmarks, facingSign);
  const merrifieldTangentLip = merrifieldTangent?.lipId ?? null;

  const ctx = { facing, facingSign, merrifieldTangent };
  const measures = SOFT_PROFILE_MEASURE_SPECS.map((spec) =>
    evaluateSpec(spec, landmarks, calibration, ctx),
  );
  const byId = Object.fromEntries(measures.map((m) => [m.id, m]));

  const softTissueCount = SOFT_TISSUE_IDS.filter((id) => Boolean(validPoint(landmarks, id))).length;
  const skeletalCount = SKELETAL_IDS.filter((id) => Boolean(validPoint(landmarks, id))).length;
  const landmarkCount = softTissueCount + skeletalCount;
  const hasFrankfort = Boolean(validPoint(landmarks, "Po") && validPoint(landmarks, "Or"));

  const warnings = [];
  if (!calibrated) {
    warnings.push(
      "Uncalibrated image: linear lip and sulcus distances are reported in pixels (px) with millimetre norms suppressed. Calibrate via DICOM pixel spacing, 2-point ruler, or manual px/mm scale for mm norms.",
    );
  }
  if (!hasFrankfort) {
    warnings.push(
      "Frankfort Horizontal landmarks (Po, Or) are omitted (profile photograph mode): Holdaway superior sulcus depth, Soft-tissue facial angle, and Merrifield Z-angle are skipped.",
    );
  }
  if (softTissueCount < SOFT_TISSUE_IDS.length) {
    warnings.push(
      `${SOFT_TISSUE_IDS.length - softTissueCount} soft-tissue landmark(s) not placed; dependent measures are marked missing.`,
    );
  }

  const summary = {
    facing,
    merrifieldTangentLip,
    hasFrankfort,
    eLineLs: byId.e_line_ls?.value ?? null,
    eLineLi: byId.e_line_li?.value ?? null,
    sLineLs: byId.s_line_ls?.value ?? null,
    sLineLi: byId.s_line_li?.value ?? null,
    hAngle: byId.h_angle?.value ?? null,
    zAngle: byId.z_angle?.value ?? null,
    nasolabialAngle: byId.nasolabial_angle?.value ?? null,
    facialConvexity: byId.facial_convexity?.value ?? null,
    linearUnit: calibrated ? "mm" : "px",
  };

  return {
    calibrated,
    calibration,
    facing,
    facingSign,
    merrifieldTangentLip,
    hasFrankfort,
    landmarkCount,
    softTissueCount,
    skeletalCount,
    totalLandmarks: LANDMARK_IDS.length,
    measures,
    byId,
    summary,
    warnings,
    disclaimer: DENTAL_DISCLAIMER,
  };
}

function extendLineSegment(a, b, extendA = 0.15, extendB = 0.15) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  return {
    a: { x: a.x - dx * extendA, y: a.y - dy * extendA },
    b: { x: b.x + dx * extendB, y: b.y + dy * extendB },
  };
}

/**
 * Convert landmark map to viewer marker descriptors with distinct soft-tissue vs
 * optional skeletal styling.
 */
export function viewerLandmarksList(
  landmarks,
  { rulerP1 = null, rulerP2 = null, showRuler = false } = {},
) {
  const list = [];
  for (const def of LANDMARK_DEFS) {
    const pt = validPoint(landmarks, def.id);
    if (!pt) continue;
    list.push({
      id: def.id,
      label: def.symbol,
      x: pt.x,
      y: pt.y,
      color: def.optional ? "#60a5fa" : "#22c55e",
    });
  }
  if (showRuler || (rulerP1 && rulerP2)) {
    if (rulerP1) {
      list.push({ id: "R1", label: "R1", x: rulerP1.x, y: rulerP1.y, color: "#f97316" });
    }
    if (rulerP2) {
      list.push({ id: "R2", label: "R2", x: rulerP2.x, y: rulerP2.y, color: "#f97316" });
    }
  }
  return list;
}

/**
 * Build soft-tissue profile reference plane overlays for canvas rendering and
 * frozen annotated PNG export.
 */
export function buildSoftProfileOverlays(
  landmarks,
  {
    showContour = true,
    showELine = true,
    showSLine = true,
    showHLine = true,
    showZLine = true,
    rulerP1 = null,
    rulerP2 = null,
    knownMm = 0,
  } = {},
) {
  const overlays = [];
  const { sign: facingSign } = detectFacing(landmarks);

  // Soft-tissue profile contour polyline
  if (showContour) {
    const chain = SOFT_TISSUE_CHAIN_IDS.map((id) => validPoint(landmarks, id)).filter(Boolean);
    if (chain.length >= 2) {
      overlays.push({
        type: "polyline",
        points: chain,
        color: "#e2e8f0",
        width: 2.0,
      });
    }
  }

  const pn = validPoint(landmarks, "Pn");
  const sn = validPoint(landmarks, "Sn");
  const np = validPoint(landmarks, "Np");
  const ls = validPoint(landmarks, "Ls");
  const pgp = validPoint(landmarks, "Pgp");
  const po = validPoint(landmarks, "Po");
  const or = validPoint(landmarks, "Or");

  // Ricketts E-line (Pn–Pg')
  if (showELine && pn && pgp) {
    const seg = extendLineSegment(pn, pgp, 0.08, 0.1);
    overlays.push({
      type: "segment",
      a: seg.a,
      b: seg.b,
      color: "#38bdf8",
      width: 2.0,
      label: "E-line",
    });
  }

  // Steiner S-line (S_mid–Pg')
  if (showSLine && sn && pn && pgp) {
    const sMid = midpoint2d(sn, pn);
    const seg = extendLineSegment(sMid, pgp, 0.12, 0.1);
    overlays.push({
      type: "segment",
      a: seg.a,
      b: seg.b,
      color: "#c084fc",
      width: 1.8,
      dash: [6, 4],
      label: "S-line",
    });
  }

  // Holdaway H-line (Ls–Pg') and soft-tissue facial plane (N'–Pg')
  if (showHLine && ls && pgp) {
    const hSeg = extendLineSegment(ls, pgp, 0.55, 0.12);
    overlays.push({
      type: "segment",
      a: hSeg.a,
      b: hSeg.b,
      color: "#22c55e",
      width: 2.0,
      label: "H-line",
    });
    if (np) {
      const fSeg = extendLineSegment(np, pgp, 0.06, 0.08);
      overlays.push({
        type: "segment",
        a: fSeg.a,
        b: fSeg.b,
        color: "#86efac",
        width: 1.5,
        dash: [4, 4],
        label: "N'–Pg'",
      });
    }
  }

  // Merrifield Profile Line (Z-line) & Frankfort Horizontal (Po–Or)
  if (showZLine) {
    if (po && or) {
      const fhSeg = extendLineSegment(po, or, 0.08, 0.28);
      overlays.push({
        type: "segment",
        a: fhSeg.a,
        b: fhSeg.b,
        color: "#fbbf24",
        width: 1.8,
        dash: [8, 4],
        label: "FH",
      });
    }
    const tangent = selectMerrifieldTangentLip(landmarks, facingSign);
    if (pgp && tangent) {
      const zSeg = extendLineSegment(tangent.point, pgp, 1.4, 0.12);
      overlays.push({
        type: "segment",
        a: zSeg.a,
        b: zSeg.b,
        color: "#fb7185",
        width: 2.0,
        dash: [3, 3],
        label: `Z-line (${tangent.lipId})`,
      });
    }
  }

  // Optional 2-point calibration ruler
  if (rulerP1 && rulerP2) {
    overlays.push({
      type: "segment",
      a: rulerP1,
      b: rulerP2,
      color: "#f97316",
      width: 2.2,
      label: knownMm > 0 ? `${knownMm} mm` : "Ruler",
    });
  }

  return overlays;
}
