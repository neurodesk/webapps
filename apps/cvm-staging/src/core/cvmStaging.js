// Pure cervical vertebral maturation (CVM) morphometry and staging engine.
// Implements:
//   - Facing-direction & head-tilt invariant C2–C4 inferior border concavity depth
//   - Dimensionless C3 & C4 vertebral body shape proxies (taper ratio & aspect ratio)
//   - Baccetti, Franchi & McNamara (2005) CS1–CS6 decision tree with transparent rule trace
//     and ambiguous/non-canonical morphology detection
//   - Mito, Sato & Mitani (2002) female Cervical Vertebral Bone Age (CVBA) regression
// Strictly preserves spatial calibration provenance: uncalibrated images stay in pixels
// and use dimensionless % concavity and shape ratios without fabricating millimetres.

import {
  calibrationFromPixelsPerMm,
  calibrationFromRuler,
  isCalibrated,
  pxToMm,
  uncalibrated,
} from "@neurodesk/dental-core/calibration";
import {
  add2d,
  dist2d,
  dot2d,
  midpoint2d,
  norm2d,
  projectPointOnLine,
  sub2d,
  unit2d,
} from "@neurodesk/dental-core/geometry2d";
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import { APP, CLINICIAN_STAGE_IDS, DEFAULTS, LANDMARK_DEFS, LANDMARK_IDS } from "../config.js";

const EPS = 1e-9;

export const SHAPE_THRESHOLDS = Object.freeze({
  taperMaxForTrapezoid: 0.85,
  aspectMaxForTrapezoid: 0.90,
  aspectMaxForHorizontalRect: 0.85,
  aspectMaxForSquare: 1.15,
  note: "Quantitative geometric proxies for Baccetti et al. (2005) qualitative vertebral body shapes (trapezoidal, horizontal rectangular, square, vertical rectangular).",
});

export const CONCAVITY_AID_NOTE =
  "Quantitative inferior-border concavity cutoffs (calibrated mm or uncalibrated % chord width) are morphometric aids to Baccetti et al. (2005) visual staging.";

export const MITO_FORMULA_LABEL =
  "Mito et al. (2002) female regression formula (derived in Japanese girls; not calibrated for males)";

export const STAGE_METADATA = Object.freeze({
  CS1: Object.freeze({
    stage: "CS1",
    label: "Cervical Stage 1 (CS1)",
    growthTiming: "Peak mandibular growth occurs on average > 2 years after this stage.",
    criteria: "Lower borders of C2, C3, and C4 are flat; bodies of C3 and C4 are trapezoidal.",
  }),
  CS2: Object.freeze({
    stage: "CS2",
    label: "Cervical Stage 2 (CS2)",
    growthTiming: "Peak mandibular growth occurs on average ~1 year after this stage.",
    criteria: "Concavity present on lower border of C2; C3 and C4 lower borders flat; bodies of C3 and C4 are trapezoidal.",
  }),
  CS3: Object.freeze({
    stage: "CS3",
    label: "Cervical Stage 3 (CS3)",
    growthTiming: "Peak mandibular growth occurs during the year after this stage.",
    criteria: "Concavities present on lower borders of C2 and C3; C4 flat; C3 and C4 bodies trapezoidal or horizontal rectangular.",
  }),
  CS4: Object.freeze({
    stage: "CS4",
    label: "Cervical Stage 4 (CS4)",
    growthTiming: "Peak mandibular growth occurred 1–2 years before this stage.",
    criteria: "Concavities present on lower borders of C2, C3, and C4; bodies of C3 and C4 are both horizontal rectangular.",
  }),
  CS5: Object.freeze({
    stage: "CS5",
    label: "Cervical Stage 5 (CS5)",
    growthTiming: "Peak mandibular growth ended at least 1 year before this stage.",
    criteria: "Concavities present on lower borders of C2, C3, and C4; at least one of C3 or C4 is square (other horizontal rectangular or square).",
  }),
  CS6: Object.freeze({
    stage: "CS6",
    label: "Cervical Stage 6 (CS6)",
    growthTiming: "Peak mandibular growth ended at least 2 years before this stage.",
    criteria: "Concavities present on lower borders of C2, C3, and C4; at least one of C3 or C4 is vertical rectangular (other square or vertical rectangular).",
  }),
});

const SHAPE_RANK = Object.freeze({
  trapezoidal: 0,
  "horizontal-rectangular": 1,
  square: 2,
  "vertical-rectangular": 3,
});

function validPoint(landmarks, id) {
  const pt = landmarks?.[id];
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  return { x: Number(pt.x), y: Number(pt.y) };
}

/**
 * Resolve spatial calibration provenance from explicit ruler, manual px/mm,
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
  return uncalibrated("Uncalibrated radiograph; concavity uses % inferior chord width and lengths remain in pixels (px).");
}

/**
 * Detect anterior facing direction of the cervical spine (+1 right, -1 left)
 * purely for descriptive metadata; all morphometrics and staging are strictly
 * invariant to left-right mirroring and head-tilt rotation.
 */
export function detectFacingDirection(landmarks) {
  const pairs = [
    ["C2p", "C2a"],
    ["C3lp", "C3la"],
    ["C4lp", "C4la"],
  ];
  let sumDx = 0;
  let count = 0;
  for (const [pId, aId] of pairs) {
    const p = validPoint(landmarks, pId);
    const a = validPoint(landmarks, aId);
    if (p && a) {
      sumDx += a.x - p.x;
      count += 1;
    }
  }
  if (count === 0 || Math.abs(sumDx) <= EPS) return "unknown";
  return sumDx >= 0 ? "right" : "left";
}

/**
 * Compute cranial (superior) unit hint vector from C3 and C4 vertebral bodies
 * so C2's upward concavity orientation is strictly invariant to left-right
 * mirroring and arbitrary 2D head-tilt rotation.
 */
function computeSpineUpHint(landmarks) {
  const vectors = [];
  const c3up = validPoint(landmarks, "C3up");
  const c3ua = validPoint(landmarks, "C3ua");
  const c3lp = validPoint(landmarks, "C3lp");
  const c3la = validPoint(landmarks, "C3la");
  if (c3up && c3ua && c3lp && c3la) {
    const v3 = unit2d(sub2d(midpoint2d(c3up, c3ua), midpoint2d(c3lp, c3la)));
    if (v3) vectors.push(v3);
  }
  const c4up = validPoint(landmarks, "C4up");
  const c4ua = validPoint(landmarks, "C4ua");
  const c4lp = validPoint(landmarks, "C4lp");
  const c4la = validPoint(landmarks, "C4la");
  if (c4up && c4ua && c4lp && c4la) {
    const v4 = unit2d(sub2d(midpoint2d(c4up, c4ua), midpoint2d(c4lp, c4la)));
    if (v4) vectors.push(v4);
  }
  if (vectors.length === 2) {
    const combined = unit2d(add2d(vectors[0], vectors[1]));
    if (combined) return combined;
  }
  if (vectors.length >= 1) return vectors[0];

  // Fallback: C3 inferior midpoint toward C2 inferior midpoint.
  const c2p = validPoint(landmarks, "C2p");
  const c2a = validPoint(landmarks, "C2a");
  if (c2p && c2a && c3lp && c3la) {
    const fallback = unit2d(sub2d(midpoint2d(c2p, c2a), midpoint2d(c3lp, c3la)));
    if (fallback) return fallback;
  }
  return { x: 0, y: -1 };
}

/**
 * Compute facing- and head-tilt-invariant signed upward concavity depth
 * of inferior border (p, m, a) perpendicular to chord p–a, oriented toward upHint.
 */
export function computeConcavity(
  p,
  m,
  a,
  upHint,
  calibration,
  {
    concavityThresholdMm = DEFAULTS.concavityThresholdMm,
    concavityThresholdPct = DEFAULTS.concavityThresholdPct,
  } = {},
) {
  const calibrated = isCalibrated(calibration);
  if (!p || !m || !a) {
    return {
      valid: false,
      chordPx: null,
      chordMm: null,
      depthPx: null,
      depthMm: null,
      concavityPct: null,
      concave: false,
      criterionUsed: calibrated ? "mm" : "percent",
      thresholdUsed: calibrated ? concavityThresholdMm : concavityThresholdPct,
      foot: null,
      projectionT: null,
      midpointOutsideChord: false,
    };
  }

  const chordVec = sub2d(a, p);
  const chordPx = norm2d(chordVec);
  const u = unit2d(chordVec);
  if (!u || chordPx <= EPS) {
    return {
      valid: false,
      chordPx: 0,
      chordMm: calibrated ? 0 : null,
      depthPx: null,
      depthMm: null,
      concavityPct: null,
      concave: false,
      criterionUsed: calibrated ? "mm" : "percent",
      thresholdUsed: calibrated ? concavityThresholdMm : concavityThresholdPct,
      foot: null,
      projectionT: null,
      midpointOutsideChord: false,
    };
  }

  // Two unit normals perpendicular to chord p–a; select the one aligned with upHint.
  const n1 = { x: -u.y, y: u.x };
  const n2 = { x: u.y, y: -u.x };
  const hint = upHint && norm2d(upHint) > EPS ? upHint : { x: 0, y: -1 };
  const upNormal = dot2d(n1, hint) >= dot2d(n2, hint) ? n1 : n2;

  const depthPx = dot2d(sub2d(m, p), upNormal);
  const depthMm = calibrated ? pxToMm(depthPx, calibration) : null;
  const chordMm = calibrated ? pxToMm(chordPx, calibration) : null;
  const concavityPct = (depthPx / chordPx) * 100;
  const proj = projectPointOnLine(m, p, a);
  const foot = proj ? proj.foot : midpoint2d(p, a);
  const projectionT = proj ? proj.t : 0.5;
  const midpointOutsideChord = projectionT < 0 || projectionT > 1;

  const criterionUsed = calibrated ? "mm" : "percent";
  const thresholdUsed = calibrated ? concavityThresholdMm : concavityThresholdPct;
  const concave = calibrated
    ? depthMm >= concavityThresholdMm
    : concavityPct >= concavityThresholdPct;

  return {
    valid: true,
    chordPx,
    chordMm,
    depthPx,
    depthMm,
    concavityPct,
    concave,
    criterionUsed,
    thresholdUsed,
    foot,
    projectionT,
    midpointOutsideChord,
  };
}

/**
 * Classify C3 or C4 vertebral body shape from dimensionless taper and aspect ratios.
 */
export function classifyVertebralBodyShape(taperRatio, aspectRatio) {
  if (!Number.isFinite(taperRatio) || !Number.isFinite(aspectRatio)) {
    return null;
  }
  if (
    taperRatio < SHAPE_THRESHOLDS.taperMaxForTrapezoid &&
    aspectRatio < SHAPE_THRESHOLDS.aspectMaxForTrapezoid
  ) {
    return "trapezoidal";
  }
  if (aspectRatio < SHAPE_THRESHOLDS.aspectMaxForHorizontalRect) {
    return "horizontal-rectangular";
  }
  if (aspectRatio <= SHAPE_THRESHOLDS.aspectMaxForSquare) {
    return "square";
  }
  return "vertical-rectangular";
}

/**
 * Compute full C3 or C4 vertebral body morphometrics and inferior concavity.
 */
export function computeVertebralBody(id, { up, ua, lp, m, la }, calibration, opts = {}) {
  const calibrated = isCalibrated(calibration);
  const upHint = up && ua && lp && la ? sub2d(midpoint2d(up, ua), midpoint2d(lp, la)) : { x: 0, y: -1 };
  const concavity = computeConcavity(lp, m, la, upHint, calibration, opts);

  if (!up || !ua || !lp || !la) {
    return {
      id,
      valid: false,
      concavity,
      ahPx: null,
      ahMm: null,
      phPx: null,
      phMm: null,
      apSupPx: null,
      apSupMm: null,
      apInfPx: null,
      apInfMm: null,
      apPx: null,
      apMm: null,
      hPx: null,
      hMm: null,
      taperRatio: null,
      aspectRatio: null,
      shape: null,
    };
  }

  const ahPx = dist2d(ua, la);
  const phPx = dist2d(up, lp);
  const apSupPx = dist2d(up, ua);
  const apInfPx = dist2d(lp, la);
  const apPx = 0.5 * (apSupPx + apInfPx);
  const hPx = 0.5 * (ahPx + phPx);
  const taperRatio = phPx > EPS ? ahPx / phPx : null;
  const aspectRatio = apPx > EPS ? hPx / apPx : null;
  const shape = classifyVertebralBodyShape(taperRatio, aspectRatio);

  return {
    id,
    valid: Boolean(concavity.valid && taperRatio !== null && aspectRatio !== null),
    concavity,
    ahPx,
    ahMm: calibrated ? pxToMm(ahPx, calibration) : null,
    phPx,
    phMm: calibrated ? pxToMm(phPx, calibration) : null,
    apSupPx,
    apSupMm: calibrated ? pxToMm(apSupPx, calibration) : null,
    apInfPx,
    apInfMm: calibrated ? pxToMm(apInfPx, calibration) : null,
    apPx,
    apMm: calibrated ? pxToMm(apPx, calibration) : null,
    hPx,
    hMm: calibrated ? pxToMm(hPx, calibration) : null,
    taperRatio,
    aspectRatio,
    shape,
  };
}

/**
 * Compute Mito, Sato & Mitani (2002) Cervical Vertebral Bone Age (CVBA).
 * Exact published regression formula (dimensionless ratios — exact even when uncalibrated):
 *   CVBA = -0.20 + 6.20 * (AH3 / AP3) + 5.90 * (AH4 / AP4) + 4.74 * (AH4 / PH4)
 */
export function computeMitoCvba(c3, c4, patientSex = DEFAULTS.patientSex) {
  const valid =
    Boolean(c3 && c4) &&
    Number.isFinite(c3.ahPx) &&
    Number.isFinite(c3.apPx) &&
    c3.apPx > EPS &&
    Number.isFinite(c4.ahPx) &&
    Number.isFinite(c4.apPx) &&
    c4.apPx > EPS &&
    Number.isFinite(c4.phPx) &&
    c4.phPx > EPS;

  const ah3OverAp3 = valid ? c3.ahPx / c3.apPx : null;
  const ah4OverAp4 = valid ? c4.ahPx / c4.apPx : null;
  const ah4OverPh4 = valid ? c4.ahPx / c4.phPx : null;
  const cvbaYears = valid
    ? -0.20 + 6.20 * ah3OverAp3 + 5.90 * ah4OverAp4 + 4.74 * ah4OverPh4
    : null;

  const applicableToSex = patientSex === "female";
  const sexWarning = applicableToSex
    ? null
    : patientSex === "male"
      ? "Patient sex is set to Male: Mito et al. (2002) CVBA was derived exclusively in Japanese girls and is not calibrated for males."
      : "Patient sex is Unspecified: Mito et al. (2002) CVBA was derived exclusively in Japanese girls and is not calibrated for males.";

  return {
    valid,
    cvbaYears,
    ah3OverAp3,
    ah4OverAp4,
    ah4OverPh4,
    patientSex,
    applicableToSex,
    sexWarning,
    formulaLabel: MITO_FORMULA_LABEL,
    formulaExpression: "CVBA = -0.20 + 6.20 * (AH3 / AP3) + 5.90 * (AH4 / AP4) + 4.74 * (AH4 / PH4)",
    citation: "Mito, Sato & Mitani (2002) Am J Orthod Dentofacial Orthop 122(4):380–385",
  };
}

function shapePenaltyForStage(stage, s3, s4) {
  const r3 = SHAPE_RANK[s3];
  const r4 = SHAPE_RANK[s4];
  if (r3 === undefined || r4 === undefined) return 4;
  switch (stage) {
    case "CS1":
    case "CS2":
      return Math.abs(r3 - 0) + Math.abs(r4 - 0);
    case "CS3":
      return (r3 > 1 ? r3 - 1 : 0) + (r4 > 1 ? r4 - 1 : 0);
    case "CS4":
      return Math.abs(r3 - 1) + Math.abs(r4 - 1);
    case "CS5": {
      const pairs = [
        [1, 2],
        [2, 1],
        [2, 2],
      ];
      return Math.min(...pairs.map(([a, b]) => Math.abs(r3 - a) + Math.abs(r4 - b)));
    }
    case "CS6": {
      const pairs = [
        [2, 3],
        [3, 2],
        [3, 3],
      ];
      return Math.min(...pairs.map(([a, b]) => Math.abs(r3 - a) + Math.abs(r4 - b)));
    }
    default:
      return 4;
  }
}

/**
 * Evaluate Baccetti, Franchi & McNamara (2005) CS1–CS6 decision tree with
 * transparent rule trace and non-canonical/ambiguous morphology detection.
 */
export function classifyBaccettiStage({ c2, c3, c4 }) {
  const c2c = Boolean(c2?.concavity?.concave);
  const c3c = Boolean(c3?.concavity?.concave);
  const c4c = Boolean(c4?.concavity?.concave);
  const s3 = c3?.shape ?? null;
  const s4 = c4?.shape ?? null;

  const formatDepth = (conc) => {
    if (!conc?.valid) return "invalid";
    const pct = `${conc.concavityPct.toFixed(1)}%`;
    return conc.depthMm !== null ? `${conc.depthMm.toFixed(2)} mm (${pct})` : `${conc.depthPx.toFixed(1)} px (${pct})`;
  };

  const ruleTrace = [
    {
      step: "Inferior border concavities (C2–C4)",
      observed: `C2 ${c2c ? "concave" : "flat"} [${formatDepth(c2?.concavity)}] · C3 ${c3c ? "concave" : "flat"} [${formatDepth(c3?.concavity)}] · C4 ${c4c ? "concave" : "flat"} [${formatDepth(c4?.concavity)}]`,
      outcome: `Pattern: ${c2c ? "C2+" : "C2−"} ${c3c ? "C3+" : "C3−"} ${c4c ? "C4+" : "C4−"}`,
    },
    {
      step: "C3 vertebral body shape proxy",
      observed: Number.isFinite(c3?.taperRatio) && Number.isFinite(c3?.aspectRatio)
        ? `AH/PH = ${c3.taperRatio.toFixed(2)}, H/AP = ${c3.aspectRatio.toFixed(2)}`
        : "Incomplete C3 landmarks",
      outcome: s3 || "unknown",
    },
    {
      step: "C4 vertebral body shape proxy",
      observed: Number.isFinite(c4?.taperRatio) && Number.isFinite(c4?.aspectRatio)
        ? `AH/PH = ${c4.taperRatio.toFixed(2)}, H/AP = ${c4.aspectRatio.toFixed(2)}`
        : "Incomplete C4 landmarks",
      outcome: s4 || "unknown",
    },
  ];

  // Canonical Baccetti (2005) checks
  let canonicalStage = null;
  const isTrap = (s) => s === "trapezoidal";
  const isHoriz = (s) => s === "horizontal-rectangular";
  const isSquare = (s) => s === "square";
  const isVert = (s) => s === "vertical-rectangular";

  if (!c2c && !c3c && !c4c && isTrap(s3) && isTrap(s4)) {
    canonicalStage = "CS1";
  } else if (c2c && !c3c && !c4c && isTrap(s3) && isTrap(s4)) {
    canonicalStage = "CS2";
  } else if (
    c2c &&
    c3c &&
    !c4c &&
    (isTrap(s3) || isHoriz(s3)) &&
    (isTrap(s4) || isHoriz(s4))
  ) {
    canonicalStage = "CS3";
  } else if (c2c && c3c && c4c && isHoriz(s3) && isHoriz(s4)) {
    canonicalStage = "CS4";
  } else if (
    c2c &&
    c3c &&
    c4c &&
    (isSquare(s3) || isSquare(s4)) &&
    (isHoriz(s3) || isSquare(s3)) &&
    (isHoriz(s4) || isSquare(s4))
  ) {
    canonicalStage = "CS5";
  } else if (
    c2c &&
    c3c &&
    c4c &&
    (isVert(s3) || isVert(s4)) &&
    (isSquare(s3) || isVert(s3)) &&
    (isSquare(s4) || isVert(s4))
  ) {
    canonicalStage = "CS6";
  }

  if (canonicalStage) {
    const meta = STAGE_METADATA[canonicalStage];
    ruleTrace.push({
      step: "Baccetti (2005) canonical stage match",
      observed: meta.criteria,
      outcome: `${canonicalStage} (canonical match)`,
    });
    return {
      ruleStage: canonicalStage,
      provisionalStage: canonicalStage,
      canonicalMatch: true,
      ambiguous: false,
      mismatchReasons: [],
      growthTiming: meta.growthTiming,
      stageDescription: meta.criteria,
      ruleTrace,
    };
  }

  // Non-canonical / ambiguous morphology: identify exact mismatch reasons & closest provisional stage.
  const mismatchReasons = [];
  if (!c2c && (c3c || c4c)) {
    mismatchReasons.push(
      `Non-canonical concavity sequence: ${c3c && c4c ? "C3 and C4 are" : c3c ? "C3 is" : "C4 is"} concave while C2 inferior border is flat.`,
    );
  }
  if (c2c && !c3c && c4c) {
    mismatchReasons.push(
      "Non-canonical concavity sequence: C4 inferior border is concave while C3 inferior border is flat.",
    );
  }

  if (!c2c && !c3c && !c4c && (!isTrap(s3) || !isTrap(s4))) {
    mismatchReasons.push(
      `Body shape mismatch for flat C2–C4 borders (CS1 expects both C3 & C4 trapezoidal; observed C3 ${s3}, C4 ${s4}).`,
    );
  } else if (c2c && !c3c && !c4c && (!isTrap(s3) || !isTrap(s4))) {
    mismatchReasons.push(
      `Body shape mismatch for C2-only concavity (CS2 expects both C3 & C4 trapezoidal; observed C3 ${s3}, C4 ${s4}).`,
    );
  } else if (c2c && c3c && !c4c && (!(isTrap(s3) || isHoriz(s3)) || !(isTrap(s4) || isHoriz(s4)))) {
    mismatchReasons.push(
      `Body shape mismatch for C2–C3 concavity pattern (CS3 expects C3 & C4 trapezoidal or horizontal-rectangular; observed C3 ${s3}, C4 ${s4}).`,
    );
  } else if (c2c && c3c && c4c) {
    mismatchReasons.push(
      `Body shape mismatch for C2–C4 all-concave pattern (observed C3 ${s3}, C4 ${s4}; does not cleanly match CS4 horizontal-rectangular, CS5 square/horizontal-rectangular, or CS6 vertical-rectangular/square).`,
    );
  }

  const candidates = [
    { stage: "CS1", conc: [false, false, false] },
    { stage: "CS2", conc: [true, false, false] },
    { stage: "CS3", conc: [true, true, false] },
    { stage: "CS4", conc: [true, true, true] },
    { stage: "CS5", conc: [true, true, true] },
    { stage: "CS6", conc: [true, true, true] },
  ];

  let bestStage = "CS3";
  let bestScore = Infinity;
  for (const cand of candidates) {
    const concDist =
      (c2c !== cand.conc[0] ? 2 : 0) +
      (c3c !== cand.conc[1] ? 2 : 0) +
      (c4c !== cand.conc[2] ? 2 : 0);
    const shapeDist = shapePenaltyForStage(cand.stage, s3, s4);
    const total = concDist + shapeDist;
    if (total < bestScore) {
      bestScore = total;
      bestStage = cand.stage;
    }
  }

  const meta = STAGE_METADATA[bestStage];
  ruleTrace.push({
    step: "Baccetti (2005) canonical stage match",
    observed: mismatchReasons.join(" "),
    outcome: `Ambiguous — provisional closest stage ${bestStage} (clinician visual confirmation required)`,
  });

  return {
    ruleStage: bestStage,
    provisionalStage: bestStage,
    canonicalMatch: false,
    ambiguous: true,
    mismatchReasons,
    growthTiming: meta.growthTiming,
    stageDescription: meta.criteria,
    ruleTrace,
  };
}

/**
 * Full deterministic CVM staging evaluation from 13 C2–C4 landmarks, spatial
 * calibration provenance, and user options.
 */
export function evaluateCvmStaging(
  landmarks,
  calibration = uncalibrated(),
  {
    patientSex = DEFAULTS.patientSex,
    clinicianStage = DEFAULTS.clinicianStage,
    concavityThresholdMm = DEFAULTS.concavityThresholdMm,
    concavityThresholdPct = DEFAULTS.concavityThresholdPct,
  } = {},
) {
  const calibrated = isCalibrated(calibration);
  const missing = LANDMARK_IDS.filter((id) => !validPoint(landmarks, id));
  if (missing.length > 0) {
    throw new Error(`Missing or invalid cervical vertebral landmarks: ${missing.join(", ")}.`);
  }

  const thresholdOpts = { concavityThresholdMm, concavityThresholdPct };
  const spineUpHint = computeSpineUpHint(landmarks);

  const c2Concavity = computeConcavity(
    validPoint(landmarks, "C2p"),
    validPoint(landmarks, "C2m"),
    validPoint(landmarks, "C2a"),
    spineUpHint,
    calibration,
    thresholdOpts,
  );
  const c2 = {
    id: "C2",
    valid: c2Concavity.valid,
    concavity: c2Concavity,
  };

  const c3 = computeVertebralBody(
    "C3",
    {
      up: validPoint(landmarks, "C3up"),
      ua: validPoint(landmarks, "C3ua"),
      lp: validPoint(landmarks, "C3lp"),
      m: validPoint(landmarks, "C3m"),
      la: validPoint(landmarks, "C3la"),
    },
    calibration,
    thresholdOpts,
  );

  const c4 = computeVertebralBody(
    "C4",
    {
      up: validPoint(landmarks, "C4up"),
      ua: validPoint(landmarks, "C4ua"),
      lp: validPoint(landmarks, "C4lp"),
      m: validPoint(landmarks, "C4m"),
      la: validPoint(landmarks, "C4la"),
    },
    calibration,
    thresholdOpts,
  );

  if (!c2.valid || !c3.valid || !c4.valid) {
    throw new Error("Degenerate cervical vertebral landmark geometry (zero-length border or height).");
  }

  const decision = classifyBaccettiStage({ c2, c3, c4 });
  const clinicianConfirmedStage =
    clinicianStage && clinicianStage !== "auto" && CLINICIAN_STAGE_IDS.includes(clinicianStage)
      ? clinicianStage
      : null;
  const finalStage = clinicianConfirmedStage ?? decision.ruleStage;
  const stageSource = clinicianConfirmedStage
    ? "clinician-override"
    : decision.ambiguous
      ? "rule-based-provisional"
      : "rule-based";
  const finalMeta = STAGE_METADATA[finalStage];

  const ruleTrace = [
    ...decision.ruleTrace,
    {
      step: "Clinician visual confirmation",
      observed: clinicianConfirmedStage
        ? `Clinician confirmed ${clinicianConfirmedStage} (rule-based: ${decision.ruleStage})`
        : "Auto (no clinician override applied)",
      outcome: `Final stage: ${finalStage} (${stageSource})`,
    },
  ];

  const mitoCvba = computeMitoCvba(c3, c4, patientSex);
  const facing = detectFacingDirection(landmarks);

  const warnings = [];
  if (decision.ambiguous) {
    for (const reason of decision.mismatchReasons) {
      warnings.push(
        `${reason} Provisional stage ${decision.provisionalStage} requires clinician visual confirmation.`,
      );
    }
  }
  if (!calibrated) {
    warnings.push(
      `Radiograph is uncalibrated (px); inferior border concavities are evaluated via dimensionless % inferior chord width (>= ${concavityThresholdPct.toFixed(1)}%) and millimetres are not fabricated.`,
    );
  }
  if (mitoCvba.sexWarning) {
    warnings.push(mitoCvba.sexWarning);
  }
  for (const v of [c2, c3, c4]) {
    if (v.concavity.midpointOutsideChord) {
      warnings.push(
        `${v.id} inferior midpoint projects outside the posterior–anterior chord; verify landmark placement.`,
      );
    }
  }

  const lengthUnit = calibrated ? "mm" : "px";
  const linearVal = (mmVal, pxVal) => (calibrated ? mmVal : pxVal);

  const measures = [
    {
      id: "c2_concavity_depth",
      label: "C2 Inferior Concavity Depth",
      group: "C2 Concavity",
      value: linearVal(c2.concavity.depthMm, c2.concavity.depthPx),
      unit: lengthUnit,
      valuePx: c2.concavity.depthPx,
      status: c2.concavity.concave ? "concave" : "flat",
      citation: "Baccetti et al. (2005)",
    },
    {
      id: "c2_concavity_pct",
      label: "C2 Inferior Concavity (% chord)",
      group: "C2 Concavity",
      value: c2.concavity.concavityPct,
      unit: "%",
      valuePx: null,
      status: c2.concavity.concave ? "concave" : "flat",
      citation: "Baccetti et al. (2005) quantitative aid",
    },
    {
      id: "c3_concavity_depth",
      label: "C3 Inferior Concavity Depth",
      group: "C3 Morphometry",
      value: linearVal(c3.concavity.depthMm, c3.concavity.depthPx),
      unit: lengthUnit,
      valuePx: c3.concavity.depthPx,
      status: c3.concavity.concave ? "concave" : "flat",
      citation: "Baccetti et al. (2005)",
    },
    {
      id: "c3_concavity_pct",
      label: "C3 Inferior Concavity (% chord)",
      group: "C3 Morphometry",
      value: c3.concavity.concavityPct,
      unit: "%",
      valuePx: null,
      status: c3.concavity.concave ? "concave" : "flat",
      citation: "Baccetti et al. (2005) quantitative aid",
    },
    {
      id: "c3_ah",
      label: "C3 Anterior Height (AH3)",
      group: "C3 Morphometry",
      value: linearVal(c3.ahMm, c3.ahPx),
      unit: lengthUnit,
      valuePx: c3.ahPx,
      status: c3.shape,
      citation: "Mito et al. (2002)",
    },
    {
      id: "c3_ph",
      label: "C3 Posterior Height (PH3)",
      group: "C3 Morphometry",
      value: linearVal(c3.phMm, c3.phPx),
      unit: lengthUnit,
      valuePx: c3.phPx,
      status: c3.shape,
      citation: "Mito et al. (2002)",
    },
    {
      id: "c3_ap",
      label: "C3 Anteroposterior Width (AP3)",
      group: "C3 Morphometry",
      value: linearVal(c3.apMm, c3.apPx),
      unit: lengthUnit,
      valuePx: c3.apPx,
      status: c3.shape,
      citation: "Mito et al. (2002)",
    },
    {
      id: "c3_taper_ratio",
      label: "C3 Anterior/Posterior Taper Ratio (AH3/PH3)",
      group: "C3 Morphometry",
      value: c3.taperRatio,
      unit: "ratio",
      valuePx: null,
      status: c3.shape,
      citation: "Baccetti et al. (2005) shape proxy",
    },
    {
      id: "c3_aspect_ratio",
      label: "C3 Height/Width Aspect Ratio (H3/AP3)",
      group: "C3 Morphometry",
      value: c3.aspectRatio,
      unit: "ratio",
      valuePx: null,
      status: c3.shape,
      citation: "Baccetti et al. (2005) shape proxy",
    },
    {
      id: "c4_concavity_depth",
      label: "C4 Inferior Concavity Depth",
      group: "C4 Morphometry",
      value: linearVal(c4.concavity.depthMm, c4.concavity.depthPx),
      unit: lengthUnit,
      valuePx: c4.concavity.depthPx,
      status: c4.concavity.concave ? "concave" : "flat",
      citation: "Baccetti et al. (2005)",
    },
    {
      id: "c4_concavity_pct",
      label: "C4 Inferior Concavity (% chord)",
      group: "C4 Morphometry",
      value: c4.concavity.concavityPct,
      unit: "%",
      valuePx: null,
      status: c4.concavity.concave ? "concave" : "flat",
      citation: "Baccetti et al. (2005) quantitative aid",
    },
    {
      id: "c4_ah",
      label: "C4 Anterior Height (AH4)",
      group: "C4 Morphometry",
      value: linearVal(c4.ahMm, c4.ahPx),
      unit: lengthUnit,
      valuePx: c4.ahPx,
      status: c4.shape,
      citation: "Mito et al. (2002)",
    },
    {
      id: "c4_ph",
      label: "C4 Posterior Height (PH4)",
      group: "C4 Morphometry",
      value: linearVal(c4.phMm, c4.phPx),
      unit: lengthUnit,
      valuePx: c4.phPx,
      status: c4.shape,
      citation: "Mito et al. (2002)",
    },
    {
      id: "c4_ap",
      label: "C4 Anteroposterior Width (AP4)",
      group: "C4 Morphometry",
      value: linearVal(c4.apMm, c4.apPx),
      unit: lengthUnit,
      valuePx: c4.apPx,
      status: c4.shape,
      citation: "Mito et al. (2002)",
    },
    {
      id: "c4_taper_ratio",
      label: "C4 Anterior/Posterior Taper Ratio (AH4/PH4)",
      group: "C4 Morphometry",
      value: c4.taperRatio,
      unit: "ratio",
      valuePx: null,
      status: c4.shape,
      citation: "Baccetti et al. (2005) shape proxy",
    },
    {
      id: "c4_aspect_ratio",
      label: "C4 Height/Width Aspect Ratio (H4/AP4)",
      group: "C4 Morphometry",
      value: c4.aspectRatio,
      unit: "ratio",
      valuePx: null,
      status: c4.shape,
      citation: "Baccetti et al. (2005) shape proxy",
    },
    {
      id: "mito_cvba",
      label: "Mito (2002) CVBA (female regression formula)",
      group: "Cervical Bone Age",
      value: mitoCvba.cvbaYears,
      unit: "years",
      valuePx: null,
      status: mitoCvba.applicableToSex ? "female-cohort" : "sex-warning",
      citation: "Mito et al. (2002)",
    },
  ];

  return {
    app: APP.id,
    disclaimer: DENTAL_DISCLAIMER,
    calibrated,
    calibration,
    facing,
    landmarkCount: LANDMARK_IDS.length,
    totalLandmarks: LANDMARK_IDS.length,
    thresholds: {
      concavityThresholdMm,
      concavityThresholdPct,
      concavityAidNote: CONCAVITY_AID_NOTE,
      shapeThresholds: SHAPE_THRESHOLDS,
    },
    vertebrae: {
      C2: c2,
      C3: c3,
      C4: c4,
    },
    staging: {
      ruleStage: decision.ruleStage,
      provisionalStage: decision.provisionalStage,
      clinicianConfirmedStage,
      finalStage,
      stageSource,
      canonicalMatch: decision.canonicalMatch,
      ambiguous: decision.ambiguous,
      mismatchReasons: decision.mismatchReasons,
      growthTiming: finalMeta.growthTiming,
      stageDescription: finalMeta.criteria,
      ruleTrace,
    },
    mitoCvba,
    measures,
    warnings,
  };
}

/**
 * Convert C2–C4 landmarks (+ optional 2-point ruler markers) to RadiographViewer2D items.
 */
export function viewerLandmarksList(landmarks, { rulerP1 = null, rulerP2 = null, showRuler = false } = {}) {
  const palette = {
    C2: "#38bdf8",
    C3: "#22c55e",
    C4: "#a78bfa",
  };
  const items = [];
  for (const def of LANDMARK_DEFS) {
    const pt = validPoint(landmarks, def.id);
    if (!pt) continue;
    items.push({
      id: def.id,
      x: pt.x,
      y: pt.y,
      label: def.id,
      color: palette[def.vertebra] || "#22c55e",
    });
  }
  if (showRuler || (rulerP1 && rulerP2)) {
    if (rulerP1) items.push({ id: "R1", x: rulerP1.x, y: rulerP1.y, label: "R1", color: "#fbbf24" });
    if (rulerP2) items.push({ id: "R2", x: rulerP2.x, y: rulerP2.y, label: "R2", color: "#fbbf24" });
  }
  return items;
}

/**
 * Build interactive & snapshot-export vector overlays for C2–C4 vertebral polygons,
 * inferior chord baselines, concavity depth ticks, stage badge, and optional ruler bar.
 */
export function buildCvmOverlays(
  landmarks,
  { analysis = null, rulerP1 = null, rulerP2 = null, knownMm = 0 } = {},
) {
  const overlays = [];
  const p = (id) => validPoint(landmarks, id);

  const c2p = p("C2p");
  const c2m = p("C2m");
  const c2a = p("C2a");
  const c3up = p("C3up");
  const c3ua = p("C3ua");
  const c3lp = p("C3lp");
  const c3m = p("C3m");
  const c3la = p("C3la");
  const c4up = p("C4up");
  const c4ua = p("C4ua");
  const c4lp = p("C4lp");
  const c4m = p("C4m");
  const c4la = p("C4la");

  // C2 inferior border curve + chord baseline
  if (c2p && c2m && c2a) {
    overlays.push({
      type: "polyline",
      points: [c2p, c2m, c2a],
      color: "#38bdf8",
      width: 2.2,
    });
    overlays.push({
      type: "segment",
      a: c2p,
      b: c2a,
      color: "#94a3b8",
      width: 1.3,
      dash: [5, 4],
    });
  }

  // C3 vertebral body polygon + inferior chord baseline
  if (c3up && c3ua && c3la && c3m && c3lp) {
    overlays.push({
      type: "polyline",
      points: [c3up, c3ua, c3la, c3m, c3lp],
      closed: true,
      color: "#22c55e",
      fill: "#22c55e",
      fillAlpha: 0.14,
      width: 2.0,
    });
    overlays.push({
      type: "segment",
      a: c3lp,
      b: c3la,
      color: "#94a3b8",
      width: 1.3,
      dash: [5, 4],
    });
  }

  // C4 vertebral body polygon + inferior chord baseline
  if (c4up && c4ua && c4la && c4m && c4lp) {
    overlays.push({
      type: "polyline",
      points: [c4up, c4ua, c4la, c4m, c4lp],
      closed: true,
      color: "#a78bfa",
      fill: "#a78bfa",
      fillAlpha: 0.14,
      width: 2.0,
    });
    overlays.push({
      type: "segment",
      a: c4lp,
      b: c4la,
      color: "#94a3b8",
      width: 1.3,
      dash: [5, 4],
    });
  }

  // Concavity depth ticks (live geometric preview or from computed analysis)
  const addConcavityTick = (midPt, chordA, chordB, concObj, tag) => {
    if (!midPt || !chordA || !chordB) return;
    const foot = concObj?.foot || projectPointOnLine(midPt, chordA, chordB)?.foot;
    if (!foot) return;
    const isConc = concObj ? concObj.concave : false;
    const labelText = concObj?.valid
      ? `${tag}: ${concObj.depthMm !== null ? `${concObj.depthMm.toFixed(1)}mm` : `${concObj.concavityPct.toFixed(0)}%`}`
      : "";
    overlays.push({
      type: "segment",
      a: foot,
      b: midPt,
      color: isConc ? "#f59e0b" : "#cbd5e1",
      width: isConc ? 2.4 : 1.5,
      label: labelText,
    });
  };

  addConcavityTick(c2m, c2p, c2a, analysis?.vertebrae?.C2?.concavity, "C2");
  addConcavityTick(c3m, c3lp, c3la, analysis?.vertebrae?.C3?.concavity, "C3");
  addConcavityTick(c4m, c4lp, c4la, analysis?.vertebrae?.C4?.concavity, "C4");

  // Stage badge on top-left when analysis has been computed
  if (analysis?.staging) {
    const { finalStage, ruleStage, ambiguous, clinicianConfirmedStage } = analysis.staging;
    const c2Sign = analysis.vertebrae.C2.concavity.concave ? "C2+" : "C2−";
    const c3Sign = analysis.vertebrae.C3.concavity.concave ? "C3+" : "C3−";
    const c4Sign = analysis.vertebrae.C4.concavity.concave ? "C4+" : "C4−";
    const stageTag = clinicianConfirmedStage
      ? `${finalStage} (Confirmed · Rule ${ruleStage})`
      : ambiguous
        ? `${finalStage} (Provisional)`
        : finalStage;
    const cvbaPart = Number.isFinite(analysis.mitoCvba?.cvbaYears)
      ? ` · Mito CVBA ${analysis.mitoCvba.cvbaYears.toFixed(1)}y`
      : "";
    overlays.push({
      type: "label",
      point: { x: 14, y: 24 },
      text: `CVM ${stageTag} · ${c2Sign} ${c3Sign} ${c4Sign}${cvbaPart}`,
      color: ambiguous && !clinicianConfirmedStage ? "#fbbf24" : "#22c55e",
    });
  }

  // Optional 2-point calibration ruler
  if (rulerP1 && rulerP2) {
    const px = dist2d(rulerP1, rulerP2);
    const label = knownMm > 0 ? `${knownMm} mm (${px.toFixed(1)} px)` : `${px.toFixed(1)} px`;
    overlays.push({
      type: "segment",
      a: rulerP1,
      b: rulerP2,
      color: "#fbbf24",
      width: 2.2,
      label,
    });
  }

  return overlays;
}
