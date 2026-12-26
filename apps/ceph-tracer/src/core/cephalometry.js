// Pure lateral cephalometric geometry and multi-school orthodontic analysis engine.
// Evaluates 21 standard lateral cephalometric landmarks across:
//   - Steiner (1953)
//   - Downs (1948)
//   - Tweed (1946, 1954)
//   - McNamara (1984)
//   - Jarabak & Fizzell (1972)
//   - Jacobson Wits Appraisal (1975)
// Strictly preserves spatial calibration provenance: uncalibrated images stay in pixels
// and never fabricate millimetres.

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
  acuteLineAngleDeg,
  angle3PointsDeg,
  cross2d,
  dist2d,
  dot2d,
  projectPointOnLine,
  radToDeg,
  sub2d,
  unit2d,
  vectorAngleDeg,
} from "@neurodesk/dental-core/geometry2d";
import { evaluateMeasureSet } from "@neurodesk/dental-core/analysis";
import { DENTAL_DISCLAIMER } from "@neurodesk/dental-core/report";
import { LANDMARK_DEFS, LANDMARK_IDS, PRESET_IDS } from "../config.js";

function validPoint(landmarks, id) {
  const pt = landmarks?.[id];
  if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return null;
  return pt;
}

/**
 * Determine horizontal facing direction of the lateral cephalogram (+1 = facing right,
 * -1 = facing left) from S->N (fallback Po->Or) so signed measurements stay consistent
 * regardless of radiograph left/right orientation.
 */
export function detectFacingSign(landmarks) {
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
  return 1;
}

function calibratedLinear(rawPx, calibration) {
  if (!Number.isFinite(rawPx)) return null;
  if (isCalibrated(calibration)) {
    return { value: pxToMm(rawPx, calibration), valuePx: rawPx, unit: "mm" };
  }
  return { value: rawPx, valuePx: rawPx, unit: "px" };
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
    const base = calibrationFromRuler(rulerP1, rulerP2, knownMm, {
      kind: "ruler",
      plane: "calibration bar plane",
      label: "2-point calibration ruler",
    });
    return calibrationWithAnisotropicRatio({
      calibration: base,
      dicomCalibration,
      rulerP1,
      rulerP2,
      knownMm,
    });
  }
  if (Number.isFinite(pixelsPerMm) && pixelsPerMm > 0) {
    const base = calibrationFromPixelsPerMm(pixelsPerMm, {
      plane: "image plane",
      note: `Manual scale (${pixelsPerMm} px/mm)`,
    });
    return calibrationWithAnisotropicRatio({
      calibration: base,
      dicomCalibration,
    });
  }
  if (dicomCalibration && isCalibrated(dicomCalibration)) {
    return dicomCalibration;
  }
  if (isAnisotropicCalibration(dicomCalibration)) {
    return dicomCalibration;
  }
  return uncalibrated("Uncalibrated radiograph; linear measures remain in pixels (px).");
}

/**
 * All 24 lateral cephalometric measurement specifications across the 6 orthodontic schools.
 */
export const CEPH_MEASURE_SPECS = Object.freeze([
  // --- Steiner (1953) ---
  {
    id: "sna",
    label: "SNA (Maxillary prognathism)",
    group: "Steiner",
    kind: "angle3",
    points: ["S", "N", "A"],
    unit: "deg",
    norm: 82.0,
    sd: 2.0,
    citation: "Steiner (1953)",
    presets: ["all", "steiner"],
  },
  {
    id: "snb",
    label: "SNB (Mandibular prognathism)",
    group: "Steiner",
    kind: "angle3",
    points: ["S", "N", "B"],
    unit: "deg",
    norm: 80.0,
    sd: 2.0,
    citation: "Steiner (1953)",
    presets: ["all", "steiner"],
  },
  {
    id: "anb",
    label: "ANB (SNA − SNB)",
    group: "Steiner",
    unit: "deg",
    norm: 2.0,
    sd: 2.0,
    citation: "Steiner (1953)",
    presets: ["all", "steiner"],
    compute(landmarks) {
      const s = validPoint(landmarks, "S");
      const n = validPoint(landmarks, "N");
      const a = validPoint(landmarks, "A");
      const b = validPoint(landmarks, "B");
      if (!s || !n || !a || !b) return null;
      const sna = angle3PointsDeg(s, n, a);
      const snb = angle3PointsDeg(s, n, b);
      if (sna === null || snb === null) return null;
      return { value: sna - snb, unit: "deg" };
    },
  },
  {
    id: "sn_gogn",
    label: "SN–GoGn (Mandibular plane to SN)",
    group: "Steiner",
    kind: "line-angle",
    points: ["S", "N", "Go", "Gn"],
    unit: "deg",
    norm: 32.0,
    sd: 5.0,
    citation: "Steiner (1953)",
    presets: ["all", "steiner"],
  },
  {
    id: "u1_na_deg",
    label: "U1–NA Angle",
    group: "Steiner",
    unit: "deg",
    norm: 22.0,
    sd: 5.0,
    citation: "Steiner (1953)",
    presets: ["all", "steiner"],
    compute(landmarks) {
      const n = validPoint(landmarks, "N");
      const a = validPoint(landmarks, "A");
      const u1a = validPoint(landmarks, "U1A");
      const u1e = validPoint(landmarks, "U1E");
      if (!n || !a || !u1a || !u1e) return null;
      const na = unit2d(sub2d(a, n));
      const u1 = unit2d(sub2d(u1e, u1a));
      if (!na || !u1) return null;
      const facing = detectFacingSign(landmarks);
      const deg = -facing * radToDeg(Math.atan2(cross2d(na, u1), dot2d(na, u1)));
      return { value: deg, unit: "deg" };
    },
  },
  {
    id: "u1_na_mm",
    label: "U1–NA Distance",
    group: "Steiner",
    unit: "mm",
    norm: 4.0,
    sd: 2.0,
    requiresCalibrationForNorm: true,
    citation: "Steiner (1953)",
    presets: ["all", "steiner"],
    compute(landmarks, calibration) {
      const n = validPoint(landmarks, "N");
      const a = validPoint(landmarks, "A");
      const u1e = validPoint(landmarks, "U1E");
      if (!n || !a || !u1e) return null;
      const proj = projectPointOnLine(u1e, n, a);
      if (!proj) return null;
      const facing = detectFacingSign(landmarks);
      return calibratedLinear(-facing * proj.signedDistance, calibration);
    },
  },
  {
    id: "l1_nb_deg",
    label: "L1–NB Angle",
    group: "Steiner",
    unit: "deg",
    norm: 25.0,
    sd: 5.0,
    citation: "Steiner (1953)",
    presets: ["all", "steiner"],
    compute(landmarks) {
      const n = validPoint(landmarks, "N");
      const b = validPoint(landmarks, "B");
      const l1a = validPoint(landmarks, "L1A");
      const l1e = validPoint(landmarks, "L1E");
      if (!n || !b || !l1a || !l1e) return null;
      const bn = unit2d(sub2d(n, b));
      const l1 = unit2d(sub2d(l1e, l1a));
      if (!bn || !l1) return null;
      const facing = detectFacingSign(landmarks);
      const deg = facing * radToDeg(Math.atan2(cross2d(bn, l1), dot2d(bn, l1)));
      return { value: deg, unit: "deg" };
    },
  },
  {
    id: "l1_nb_mm",
    label: "L1–NB Distance",
    group: "Steiner",
    unit: "mm",
    norm: 4.0,
    sd: 2.0,
    requiresCalibrationForNorm: true,
    citation: "Steiner (1953)",
    presets: ["all", "steiner"],
    compute(landmarks, calibration) {
      const n = validPoint(landmarks, "N");
      const b = validPoint(landmarks, "B");
      const l1e = validPoint(landmarks, "L1E");
      if (!n || !b || !l1e) return null;
      const proj = projectPointOnLine(l1e, n, b);
      if (!proj) return null;
      const facing = detectFacingSign(landmarks);
      return calibratedLinear(-facing * proj.signedDistance, calibration);
    },
  },
  {
    id: "interincisal",
    label: "Interincisal Angle (U1–L1)",
    group: "Steiner",
    kind: "line-angle",
    directed: true,
    points: ["U1E", "U1A", "L1E", "L1A"],
    unit: "deg",
    norm: 131.0,
    sd: 6.0,
    citation: "Steiner (1953)",
    presets: ["all", "steiner", "downs"],
  },

  // --- Downs (1948) ---
  {
    id: "facial_angle",
    label: "Facial Angle (N–Pg to FH)",
    group: "Downs",
    kind: "line-angle",
    directed: true,
    points: ["Or", "Po", "N", "Pg"],
    unit: "deg",
    norm: 87.8,
    sd: 3.6,
    citation: "Downs (1948)",
    presets: ["all", "downs"],
  },
  {
    id: "y_axis",
    label: "Y-Axis (S–Gn to FH)",
    group: "Downs",
    kind: "line-angle",
    directed: true,
    points: ["Po", "Or", "S", "Gn"],
    unit: "deg",
    norm: 59.4,
    sd: 3.8,
    citation: "Downs (1948)",
    presets: ["all", "downs"],
  },

  // --- Tweed (1946, 1954) & Downs MP-FH ---
  {
    id: "fma",
    label: "FMA / MP–FH (Go–Me to FH)",
    group: "Tweed / Downs",
    kind: "line-angle",
    directed: true,
    points: ["Po", "Or", "Go", "Me"],
    unit: "deg",
    norm: 25.0,
    sd: 5.0,
    citation: "Tweed (1946, 1954); Downs (1948)",
    presets: ["all", "downs", "tweed"],
  },
  {
    id: "impa",
    label: "IMPA (L1 to Go–Me)",
    group: "Tweed",
    kind: "line-angle",
    directed: true,
    points: ["Me", "Go", "L1A", "L1E"],
    unit: "deg",
    norm: 90.0,
    sd: 5.0,
    citation: "Tweed (1946, 1954)",
    presets: ["all", "tweed"],
  },
  {
    id: "fmia",
    label: "FMIA (180° − FMA − IMPA)",
    group: "Tweed",
    unit: "deg",
    norm: 65.0,
    sd: 5.0,
    citation: "Tweed (1946, 1954)",
    presets: ["all", "tweed"],
    compute(landmarks) {
      const po = validPoint(landmarks, "Po");
      const or = validPoint(landmarks, "Or");
      const go = validPoint(landmarks, "Go");
      const me = validPoint(landmarks, "Me");
      const l1a = validPoint(landmarks, "L1A");
      const l1e = validPoint(landmarks, "L1E");
      if (!po || !or || !go || !me || !l1a || !l1e) return null;
      const fma = vectorAngleDeg(po, or, go, me);
      const impa = vectorAngleDeg(me, go, l1a, l1e);
      if (fma === null || impa === null) return null;
      return { value: 180 - fma - impa, unit: "deg" };
    },
  },

  // --- McNamara (1984) ---
  {
    id: "co_a",
    label: "Effective Midfacial Length (Co–A, medium-face composite)",
    group: "McNamara",
    kind: "distance",
    points: ["Co", "A"],
    unit: "mm",
    norm: 94.0,
    sd: 5.0,
    requiresCalibrationForNorm: true,
    citation: "McNamara (1984; medium-face composite)",
    presets: ["all", "mcnamara"],
  },
  {
    id: "co_gn",
    label: "Effective Mandibular Length (Co–Gn, medium-face composite)",
    group: "McNamara",
    kind: "distance",
    points: ["Co", "Gn"],
    unit: "mm",
    norm: 122.0,
    sd: 6.0,
    requiresCalibrationForNorm: true,
    citation: "McNamara (1984; medium-face composite)",
    presets: ["all", "mcnamara"],
  },
  {
    id: "mm_diff",
    label: "Maxillomandibular Differential (Co–Gn − Co–A, medium-face composite)",
    group: "McNamara",
    unit: "mm",
    norm: 28.0,
    sd: 4.0,
    requiresCalibrationForNorm: true,
    citation: "McNamara (1984; medium-face composite)",
    presets: ["all", "mcnamara"],
    compute(landmarks, calibration) {
      const co = validPoint(landmarks, "Co");
      const a = validPoint(landmarks, "A");
      const gn = validPoint(landmarks, "Gn");
      if (!co || !a || !gn) return null;
      const rawPx = dist2d(co, gn) - dist2d(co, a);
      return calibratedLinear(rawPx, calibration);
    },
  },
  {
    id: "n_perp_a",
    label: "N-Perp to Point A",
    group: "McNamara",
    unit: "mm",
    norm: 1.0,
    sd: 2.0,
    requiresCalibrationForNorm: true,
    citation: "McNamara (1984)",
    presets: ["all", "mcnamara"],
    compute(landmarks, calibration) {
      const po = validPoint(landmarks, "Po");
      const or = validPoint(landmarks, "Or");
      const n = validPoint(landmarks, "N");
      const a = validPoint(landmarks, "A");
      if (!po || !or || !n || !a) return null;
      const fhUnit = unit2d(sub2d(or, po));
      if (!fhUnit) return null;
      const rawPx = dot2d(sub2d(a, n), fhUnit);
      return calibratedLinear(rawPx, calibration);
    },
  },
  {
    id: "n_perp_pg",
    label: "N-Perp to Pogonion (pooled adult)",
    group: "McNamara",
    unit: "mm",
    norm: -2.0,
    sd: 4.0,
    requiresCalibrationForNorm: true,
    citation: "McNamara (1984; pooled adult)",
    presets: ["all", "mcnamara"],
    compute(landmarks, calibration) {
      const po = validPoint(landmarks, "Po");
      const or = validPoint(landmarks, "Or");
      const n = validPoint(landmarks, "N");
      const pg = validPoint(landmarks, "Pg");
      if (!po || !or || !n || !pg) return null;
      const fhUnit = unit2d(sub2d(or, po));
      if (!fhUnit) return null;
      const rawPx = dot2d(sub2d(pg, n), fhUnit);
      return calibratedLinear(rawPx, calibration);
    },
  },
  {
    id: "lafh",
    label: "Lower Anterior Facial Height (ANS–Me, pooled adult)",
    group: "McNamara",
    kind: "distance",
    points: ["ANS", "Me"],
    unit: "mm",
    norm: 69.0,
    sd: 5.0,
    requiresCalibrationForNorm: true,
    citation: "McNamara (1984; pooled adult)",
    presets: ["all", "mcnamara"],
  },

  // --- Jarabak & Fizzell (1972) ---
  {
    id: "saddle_angle",
    label: "Saddle Angle (N–S–Ar)",
    group: "Jarabak",
    kind: "angle3",
    points: ["N", "S", "Ar"],
    unit: "deg",
    norm: 123.0,
    sd: 5.0,
    citation: "Jarabak & Fizzell (1972)",
    presets: ["all", "jarabak"],
  },
  {
    id: "cranial_base_angle",
    label: "Cranial Base Angle (N–S–Ba)",
    group: "Jarabak",
    kind: "angle3",
    points: ["N", "S", "Ba"],
    unit: "deg",
    norm: null,
    sd: null,
    citation: "Cranial base flexure (N–S–Ba; Jarabak N–S–Ar norm not applied)",
    presets: ["all", "jarabak"],
  },
  {
    id: "pfh_afh_ratio",
    label: "Facial Height Ratio (S–Go / N–Me)",
    group: "Jarabak",
    kind: "ratio-percent",
    points: ["S", "Go", "N", "Me"],
    unit: "%",
    norm: 63.5,
    sd: 3.5,
    citation: "Jarabak & Fizzell (1972)",
    presets: ["all", "jarabak"],
  },

  // --- Jacobson Wits Appraisal (1975) ---
  {
    id: "wits",
    label: "Wits Appraisal (AO–BO on OP, pooled adult)",
    group: "Jacobson",
    unit: "mm",
    norm: -0.5,
    sd: 2.5,
    requiresCalibrationForNorm: true,
    citation: "Jacobson (1975; pooled adult)",
    presets: ["all", "steiner"],
    compute(landmarks, calibration) {
      const op1 = validPoint(landmarks, "OP1");
      const op2 = validPoint(landmarks, "OP2");
      const a = validPoint(landmarks, "A");
      const b = validPoint(landmarks, "B");
      if (!op1 || !op2 || !a || !b) return null;
      let opUnit = unit2d(sub2d(op2, op1));
      if (!opUnit) return null;
      const facing = detectFacingSign(landmarks);
      if (opUnit.x * facing < 0) {
        opUnit = { x: -opUnit.x, y: -opUnit.y };
      }
      const rawPx = dot2d(sub2d(a, b), opUnit);
      return calibratedLinear(rawPx, calibration);
    },
  },
]);

/**
 * Educational/research reference classification of sagittal jaw relationship based on ANB
 * (Steiner 1953 reference thresholds). Explicitly framed as non-diagnostic.
 */
export function classifySkeletalAnb(anbDeg) {
  if (!Number.isFinite(anbDeg)) {
    return {
      skeletalClass: "Unavailable",
      rangeLabel: "ANB not computed",
      note: "Place S, N, A, and B landmarks to evaluate ANB reference criteria (research/educational only; not a clinical diagnosis).",
    };
  }
  if (anbDeg < 0) {
    return {
      skeletalClass: "Class III",
      rangeLabel: "ANB < 0°",
      note: `ANB ${anbDeg.toFixed(1)}° falls in the skeletal Class III educational reference range (ANB < 0°; Steiner 1953) — research/educational reference only, not a clinical diagnosis.`,
    };
  }
  if (anbDeg <= 4) {
    return {
      skeletalClass: "Class I",
      rangeLabel: "0° ≤ ANB ≤ 4°",
      note: `ANB ${anbDeg.toFixed(1)}° falls in the skeletal Class I educational reference range (0° ≤ ANB ≤ 4°; Steiner 1953) — research/educational reference only, not a clinical diagnosis.`,
    };
  }
  return {
    skeletalClass: "Class II",
    rangeLabel: "ANB > 4°",
    note: `ANB ${anbDeg.toFixed(1)}° falls in the skeletal Class II educational reference range (ANB > 4°; Steiner 1953) — research/educational reference only, not a clinical diagnosis.`,
  };
}

/**
 * Compute lateral cephalometric analysis across all 6 schools and return both the
 * preset-filtered measures and the complete measure map.
 */
export function computeCephalometricAnalysis(landmarks, calibration, { preset = "all" } = {}) {
  const safePreset = PRESET_IDS.includes(preset) ? preset : "all";
  const cal = calibration ?? uncalibrated();
  const isAnisotropic = isAnisotropicCalibration(cal);
  const calibrated = isCalibrated(cal) || isAnisotropic;

  let evalLandmarks = landmarks;
  let evalCal = cal;
  if (isAnisotropic) {
    evalLandmarks = {};
    for (const id of LANDMARK_IDS) {
      const pt = validPoint(landmarks, id);
      if (pt) {
        evalLandmarks[id] = {
          x: pt.x * cal.colMmPerPx,
          y: pt.y * cal.rowMmPerPx,
        };
      }
    }
    evalCal = calibrationFromPixelsPerMm(1, {
      plane: cal.plane || "DICOM anisotropic pixel spacing",
      note: cal.note,
    });
  }

  const rawAllMeasures = evaluateMeasureSet(CEPH_MEASURE_SPECS, evalLandmarks, evalCal);
  const allMeasures = isAnisotropic
    ? rawAllMeasures.map((m) => (m.valuePx !== null ? { ...m, valuePx: null } : m))
    : rawAllMeasures;
  const byId = Object.fromEntries(allMeasures.map((m) => [m.id, m]));
  const presetIds = new Set(
    CEPH_MEASURE_SPECS.filter((s) => s.presets.includes(safePreset)).map((s) => s.id),
  );
  const measures = allMeasures.filter((m) => presetIds.has(m.id));

  const missingLandmarks = LANDMARK_IDS.filter((id) => !validPoint(landmarks, id));
  const skeletalNote = classifySkeletalAnb(byId.anb?.value);

  const warnings = [];
  if (isAnisotropic) {
    warnings.push(
      `DICOM pixel spacing is anisotropic (${cal.rowMmPerPx.toFixed(4)} mm/row × ${cal.colMmPerPx.toFixed(4)} mm/col); angular and linear measurements are corrected using row and column spacing.`,
    );
  } else if (!calibrated) {
    warnings.push("Uncalibrated image: linear measures (mm norms) remain in pixels (px) and their Z-scores are omitted.");
  }
  if (missingLandmarks.length > 0) {
    warnings.push(`Missing landmarks: ${missingLandmarks.join(", ")}.`);
  }

  return {
    preset: safePreset,
    calibrated,
    anisotropic: isAnisotropic,
    calibration: cal,
    facing: detectFacingSign(landmarks) >= 0 ? "right" : "left",
    landmarkCount: LANDMARK_IDS.length - missingLandmarks.length,
    totalLandmarks: LANDMARK_IDS.length,
    missingLandmarks,
    measures,
    allMeasures,
    summary: {
      sna: byId.sna?.value ?? null,
      snb: byId.snb?.value ?? null,
      anb: byId.anb?.value ?? null,
      fma: byId.fma?.value ?? null,
      impa: byId.impa?.value ?? null,
      fmia: byId.fmia?.value ?? null,
      wits: byId.wits?.value ?? null,
      witsUnit: byId.wits?.unit ?? (calibrated ? "mm" : "px"),
      skeletalClass: skeletalNote.skeletalClass,
      skeletalRangeLabel: skeletalNote.rangeLabel,
      skeletalNote: skeletalNote.note,
    },
    warnings,
    disclaimer: DENTAL_DISCLAIMER,
  };
}

/**
 * Build geometric vector overlays (cephalometric reference planes, dental axes,
 * N-Perp, Wits projections, and optional calibration ruler) for createRadiographViewer.
 */
export function buildCephalometricOverlays(landmarks, { rulerP1 = null, rulerP2 = null, knownMm = 0 } = {}) {
  const overlays = [];
  const pt = (id) => validPoint(landmarks, id);

  const addSeg = (idA, idB, color, { dash = null, width = 1.75, label = null } = {}) => {
    const a = pt(idA);
    const b = pt(idB);
    if (!a || !b) return;
    overlays.push({ type: "segment", a, b, color, dash, width, label });
  };

  // Cranial base: S-N, S-Ar (Jarabak saddle ray), and S-Ba
  addSeg("S", "N", "#38bdf8", { width: 2.0, label: "SN" });
  addSeg("S", "Ar", "#38bdf8", { dash: [4, 3], width: 1.5 });
  addSeg("S", "Ba", "#38bdf8", { dash: [5, 4], width: 1.25 });

  // Frankfort Horizontal: Po-Or
  addSeg("Po", "Or", "#f59e0b", { width: 2.0, label: "FH" });

  // Palatal plane: PNS-ANS
  addSeg("PNS", "ANS", "#94a3b8", { dash: [4, 4], width: 1.25 });

  // Mandibular planes: Go-Gn (Steiner) and Go-Me (Downs/Tweed)
  addSeg("Go", "Gn", "#22c55e", { width: 2.0, label: "MP" });
  addSeg("Go", "Me", "#22c55e", { dash: [5, 3], width: 1.5 });

  // Occlusal plane: OP1-OP2
  addSeg("OP1", "OP2", "#e879f9", { width: 1.75, label: "OP" });

  // Sagittal skeletal lines: N-A, N-B, N-Pg, S-Gn, and McNamara Co-A / Co-Gn
  addSeg("N", "A", "#60a5fa", { width: 1.5 });
  addSeg("N", "B", "#34d399", { width: 1.5 });
  addSeg("N", "Pg", "#cbd5e1", { dash: [3, 4], width: 1.25 });
  addSeg("S", "Gn", "#fbbf24", { dash: [4, 4], width: 1.25 });
  addSeg("Co", "A", "#60a5fa", { dash: [3, 4], width: 1.25 });
  addSeg("Co", "Gn", "#34d399", { dash: [3, 4], width: 1.25 });

  // Incisor long axes: U1A-U1E and L1A-L1E
  addSeg("U1A", "U1E", "#f87171", { width: 2.0 });
  addSeg("L1A", "L1E", "#fb923c", { width: 2.0 });

  // McNamara Nasion Perpendicular (N-Perp) dropped from N perpendicular to Po-Or
  const po = pt("Po");
  const or = pt("Or");
  const n = pt("N");
  const me = pt("Me");
  if (po && or && n && me) {
    const fh = unit2d(sub2d(or, po));
    if (fh) {
      // Perpendicular pointing downward (+y)
      let perp = { x: -fh.y, y: fh.x };
      if (perp.y < 0) perp = { x: -perp.x, y: -perp.y };
      const dropLen = Math.max(40, dist2d(n, me));
      overlays.push({
        type: "segment",
        a: n,
        b: { x: n.x + perp.x * dropLen, y: n.y + perp.y * dropLen },
        color: "#f59e0b",
        dash: [3, 4],
        width: 1.25,
      });
    }
  }

  // Wits perpendicular drops from A and B onto occlusal plane OP1-OP2
  const op1 = pt("OP1");
  const op2 = pt("OP2");
  const a = pt("A");
  const b = pt("B");
  if (op1 && op2 && a && b) {
    const projA = projectPointOnLine(a, op1, op2);
    const projB = projectPointOnLine(b, op1, op2);
    if (projA) {
      overlays.push({ type: "segment", a, b: projA.foot, color: "#e879f9", dash: [2, 3], width: 1.25 });
    }
    if (projB) {
      overlays.push({ type: "segment", a: b, b: projB.foot, color: "#e879f9", dash: [2, 3], width: 1.25 });
    }
  }

  // Calibration ruler bar overlay if configured
  if (rulerP1 && rulerP2 && Number.isFinite(rulerP1.x) && Number.isFinite(rulerP2.x)) {
    const label = Number.isFinite(knownMm) && knownMm > 0 ? `${knownMm} mm` : "Ruler";
    overlays.push({
      type: "segment",
      a: rulerP1,
      b: rulerP2,
      color: "#fde047",
      width: 2.25,
      label,
    });
  }

  return overlays;
}

/**
 * Convert landmark map into the array format expected by createRadiographViewer.
 */
export function viewerLandmarksList(landmarks, { rulerP1 = null, rulerP2 = null, showRuler = false } = {}) {
  const groupColors = {
    "Cranial base": "#38bdf8",
    Maxilla: "#60a5fa",
    Mandible: "#22c55e",
    Dental: "#f87171",
    Occlusal: "#e879f9",
  };
  const items = [];
  for (const def of LANDMARK_DEFS) {
    const pt = validPoint(landmarks, def.id);
    if (!pt) continue;
    items.push({
      id: def.id,
      label: def.id,
      x: pt.x,
      y: pt.y,
      color: groupColors[def.group] || "#22c55e",
    });
  }
  if (showRuler || (rulerP1 && rulerP2)) {
    if (rulerP1 && Number.isFinite(rulerP1.x) && Number.isFinite(rulerP1.y)) {
      items.push({ id: "R1", label: "R1", x: rulerP1.x, y: rulerP1.y, color: "#fde047" });
    }
    if (rulerP2 && Number.isFinite(rulerP2.x) && Number.isFinite(rulerP2.y)) {
      items.push({ id: "R2", label: "R2", x: rulerP2.x, y: rulerP2.y, color: "#fde047" });
    }
  }
  return items;
}
