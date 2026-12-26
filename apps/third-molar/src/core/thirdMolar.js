// Deterministic 3D mandibular third molar impaction geometry, Pell & Gregory class/level,
// Ganss eruption ratio, 3D root-to-canal clearance, Rood & Shehab 7-sign checklist,
// and oblique M2/M3 sagittal & M3/IAN cross-sectional reslicing.
import {
  cross3,
  dist3,
  dot3,
  extractObliqueSlice,
  norm3,
  scale3,
  sub3,
} from "@neurodesk/dental-core/volume3d";
import {
  APP,
  DEFAULTS,
  POINT_LANDMARK_DEFS,
  POINT_LANDMARK_IDS,
  ROOD_SHEHAB_SIGNS,
  TOOTH_FDI_IDS,
} from "../config.js";

function isFinitePoint3(pt) {
  return Array.isArray(pt) && pt.length === 3 && pt.every(Number.isFinite);
}

function closestPointOnSegment3(p, a, b) {
  const ab = sub3(b, a);
  const ap = sub3(p, a);
  const ab2 = dot3(ab, ab);
  const t = ab2 < 1e-12 ? 0 : Math.max(0, Math.min(1, dot3(ap, ab) / ab2));
  const point = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t];
  return {
    point,
    dist: dist3(p, point),
    t,
  };
}

/**
 * Validate that all 9 anatomical 3D landmarks and >= 2 mandibular canal centerline points
 * are present and non-degenerate. Never fabricates missing landmarks.
 */
export function validateLandmarks(landmarks) {
  if (!landmarks || typeof landmarks !== "object") {
    throw new Error(
      "Missing 3D landmarks. Place all M2, M3, ramus, and mandibular canal landmarks on the MPR panels (or provide landmarksJson).",
    );
  }
  const missing = [];
  for (const def of POINT_LANDMARK_DEFS) {
    if (!isFinitePoint3(landmarks[def.id])) {
      missing.push(def.short);
    }
  }
  const canal = Array.isArray(landmarks.canalPointsMm)
    ? landmarks.canalPointsMm.filter(isFinitePoint3)
    : [];
  if (canal.length < 2) {
    missing.push("Canal (≥ 2 pts)");
  }
  if (missing.length > 0) {
    throw new Error(
      `Incomplete 3D landmarks — missing: ${missing.join(", ")}. Place all landmarks on the MPR viewer or supply landmarksJson.`,
    );
  }

  if (dist3(landmarks.m2OcclusalMm, landmarks.m2ApexMm) < 1e-3) {
    throw new Error("M2 occlusal and M2 apex landmarks must be distinct points.");
  }
  if (dist3(landmarks.m3CrownCenterMm, landmarks.m3ApexMm) < 1e-3) {
    throw new Error("M3 crown center and M3 apex landmarks must be distinct points.");
  }
  if (dist3(landmarks.m3CrownMesialMm, landmarks.m3CrownDistalMm) < 1e-3) {
    throw new Error("M3 mesial and distal crown margins must be distinct points.");
  }

  return {
    ...Object.fromEntries(POINT_LANDMARK_IDS.map((id) => [id, landmarks[id].map(Number)])),
    canalPointsMm: canal.map((pt) => pt.map(Number)),
  };
}

/**
 * Build an orthonormal patient-space tooth frame:
 *   uSup    : superior direction along M2 long axis (apex -> occlusal)
 *   uMes    : mesial (anterior) occlusal axis orthogonal to uSup (M2 distal -> M2 occlusal)
 *   uBuccal : buccal (outward) direction (right-handed for FDI #48, mirrored for FDI #38)
 */
export function computeToothFrame(landmarks, toothFdi = DEFAULTS.toothFdi) {
  const fdi = String(toothFdi || DEFAULTS.toothFdi);
  if (!TOOTH_FDI_IDS.includes(fdi)) {
    throw new Error(`Unsupported tooth FDI "${fdi}". Expected "38" or "48".`);
  }
  const uSup = norm3(sub3(landmarks.m2OcclusalMm, landmarks.m2ApexMm));

  const tryMesial = (vec) => {
    const proj = sub3(vec, scale3(uSup, dot3(vec, uSup)));
    const len = Math.hypot(proj[0], proj[1], proj[2]);
    return len > 1e-4 ? scale3(proj, 1 / len) : null;
  };

  // Derive the mesial-distal occlusal axis from M2/M3 tooth landmarks rather than the
  // ascending ramus point so vertical or buccal shifts of ramusAnteriorMm never tilt uMes.
  const uMes =
    tryMesial(sub3(landmarks.m2OcclusalMm, landmarks.m2DistalMm)) ||
    tryMesial(sub3(landmarks.m2OcclusalMm, landmarks.m3CrownCenterMm)) ||
    tryMesial(sub3(landmarks.m2OcclusalMm, landmarks.m3ApexMm)) ||
    tryMesial(sub3(landmarks.m2DistalMm, landmarks.ramusAnteriorMm)) ||
    tryMesial([0, 1, 0]) ||
    [1, 0, 0];

  const lat = norm3(cross3(uMes, uSup));
  const uBuccal = fdi === "38" ? scale3(lat, -1) : lat;

  return { uMes, uSup, uBuccal };
}

/**
 * Winter (1926) angulation classification from signed angle (degrees) in the sagittal tooth plane.
 * Positive = mesioangular toward M2, negative = distoangular toward ramus.
 */
export function classifyWinterAngulation(angleDeg) {
  if (!Number.isFinite(angleDeg)) {
    throw new Error("Winter angulation angle must be a finite number.");
  }
  if (angleDeg >= -10 && angleDeg <= 10) {
    return {
      angleDeg,
      classification: "Vertical",
      rangeLabel: "−10° to +10°",
    };
  }
  if (angleDeg > 10 && angleDeg < 80) {
    return {
      angleDeg,
      classification: "Mesioangular",
      rangeLabel: "+11° to +79°",
    };
  }
  if (angleDeg >= 80 && angleDeg <= 100) {
    return {
      angleDeg,
      classification: "Horizontal",
      rangeLabel: "+80° to +100°",
    };
  }
  if (angleDeg < -10 && angleDeg > -80) {
    return {
      angleDeg,
      classification: "Distoangular",
      rangeLabel: "−11° to −79°",
    };
  }
  return {
    angleDeg,
    classification: "Inverted/Other",
    rangeLabel: "> +100° or ≤ −80°",
  };
}

/**
 * Pell & Gregory (1933) vertical impaction level (A, B, C) comparing the highest M3 crown
 * point against the M2 occlusal plane and M2 CEJ along the M2 long axis.
 */
export function classifyPellGregoryLevel(landmarks, uSup) {
  const hOcclusal = dot3(landmarks.m2OcclusalMm, uSup);
  const hCej = dot3(landmarks.m2CejMm, uSup);
  const hM3Max = Math.max(
    dot3(landmarks.m3CrownMesialMm, uSup),
    dot3(landmarks.m3CrownDistalMm, uSup),
    dot3(landmarks.m3CrownCenterMm, uSup),
  );
  const depthBelowOcclusalMm = hOcclusal - hM3Max;
  const heightAboveCejMm = hM3Max - hCej;

  let level;
  let description;
  if (hM3Max >= hOcclusal - 1e-6) {
    level = "A";
    description = "At or above M2 occlusal plane";
  } else if (hM3Max >= hCej - 1e-6) {
    level = "B";
    description = "Between M2 occlusal plane and M2 CEJ";
  } else {
    level = "C";
    description = "Below M2 CEJ";
  }

  return {
    level,
    description,
    depthBelowOcclusalMm,
    heightAboveCejMm,
  };
}

/**
 * Pell & Gregory (1933) ramus relationship class (I, II, III) and Ganss et al. (1993)
 * retromolar eruption space ratio (projected retromolarSpaceMm / m3CrownWidthMm).
 *
 * Retromolar space is projected onto the mesial-distal occlusal axis (`uMes`), so vertical
 * or buccal shifts of `ramusAnteriorMm` do not inflate retromolar space or Ganss ratio.
 *
 * Pell & Gregory (1933) anatomical definitions:
 *   - Class I  : ratio >= 1.0 (full M3 crown fits anterior to the ascending ramus)
 *   - Class II : 0 < ratio < 1.0 (partial overlap of the M3 crown by the ascending ramus)
 *   - Class III: ratio <= 0 or M3 crown lies entirely within the ascending ramus
 *
 * Ganss et al. (1993) eruption space threshold:
 *   - ratio >= 1.0 : Favorable eruption space
 *   - ratio <  1.0 : Reduced eruption space
 */
export function classifyPellGregoryClassAndGanss(landmarks, uMes = null) {
  const mesAxis = uMes || computeToothFrame(landmarks).uMes;
  const retromolarSpaceMm = dot3(sub3(landmarks.m2DistalMm, landmarks.ramusAnteriorMm), mesAxis);
  const m3CrownWidthMm = dist3(landmarks.m3CrownMesialMm, landmarks.m3CrownDistalMm);
  const ganssRatio = retromolarSpaceMm / m3CrownWidthMm;

  const ramusMes = dot3(landmarks.ramusAnteriorMm, mesAxis);
  const m3MostMesial = Math.max(
    dot3(landmarks.m3CrownMesialMm, mesAxis),
    dot3(landmarks.m3CrownDistalMm, mesAxis),
    dot3(landmarks.m3CrownCenterMm, mesAxis),
  );
  const crownEntirelyWithinRamus = m3MostMesial <= ramusMes + 1e-6;

  let ramusClass;
  let description;
  if (ganssRatio <= 1e-9 || crownEntirelyWithinRamus) {
    ramusClass = "III";
    description =
      "Class III (Pell & Gregory 1933): no retromolar space anterior to ramus (ratio ≤ 0) or M3 crown entirely within ramus";
  } else if (ganssRatio >= 1.0 - 1e-9) {
    ramusClass = "I";
    description =
      "Class I (Pell & Gregory 1933): retromolar space equals or exceeds M3 crown width (ratio ≥ 1.0; full crown anterior to ramus)";
  } else {
    ramusClass = "II";
    description =
      "Class II (Pell & Gregory 1933): retromolar space less than M3 crown width with partial ramus overlap (0 < ratio < 1.0)";
  }

  const ganssPrognosis =
    ganssRatio >= 1.0 - 1e-9
      ? "Favorable eruption space (Ganss ≥ 1.0)"
      : "Reduced eruption space (Ganss < 1.0)";

  return {
    ramusClass,
    ganssRatio,
    retromolarSpaceMm,
    m3CrownWidthMm,
    ganssPrognosis,
    description,
  };
}

/**
 * Exact shortest 3D Euclidean distance from M3 root apex to mandibular canal polyline,
 * outer wall clearance (clamped at 0), and 3D topographic canal course (Tantanapornkul 2007).
 */
export function computeCanalClearance(m3ApexMm, canalPointsMm, canalRadiusMm, frame) {
  let best = null;
  for (let i = 0; i < canalPointsMm.length - 1; i++) {
    const candidate = closestPointOnSegment3(m3ApexMm, canalPointsMm[i], canalPointsMm[i + 1]);
    if (!best || candidate.dist < best.dist) {
      best = { ...candidate, segmentIndex: i };
    }
  }
  const centerlineDistanceMm = best.dist;
  const wallClearanceMm = Math.max(0, centerlineDistanceMm - canalRadiusMm);
  const closestCanalPointMm = best.point;

  const delta = sub3(closestCanalPointMm, m3ApexMm);
  const buccalOffsetMm = dot3(delta, frame.uBuccal);
  const superiorOffsetMm = dot3(delta, frame.uSup);
  const mesialOffsetMm = dot3(delta, frame.uMes);

  const blAxis = buccalOffsetMm > 0.5 ? "buccal" : buccalOffsetMm < -0.5 ? "lingual" : null;
  const siAxis = superiorOffsetMm > 0.5 ? "superior" : superiorOffsetMm < -0.5 ? "inferior" : "level";

  let canalPosition;
  let tantanapornkulClass;
  if (wallClearanceMm <= 0.2) {
    canalPosition = "contact / intimate proximity";
    tantanapornkulClass = "contact / intimate proximity";
  } else if (blAxis) {
    canalPosition = `${blAxis}-${siAxis}`;
    tantanapornkulClass = blAxis;
  } else {
    canalPosition = siAxis;
    tantanapornkulClass = siAxis;
  }

  let proximityTier;
  if (wallClearanceMm <= 0.2) {
    proximityTier = "Contact / intimate proximity (≤ 0.2 mm)";
  } else if (wallClearanceMm < 2.0) {
    proximityTier = "Close proximity (< 2.0 mm)";
  } else {
    proximityTier = "Clear separation (≥ 2.0 mm)";
  }

  return {
    centerlineDistanceMm,
    wallClearanceMm,
    canalRadiusMm,
    closestCanalPointMm,
    buccalOffsetMm,
    superiorOffsetMm,
    mesialOffsetMm,
    canalPosition,
    tantanapornkulClass,
    proximityTier,
  };
}

/**
 * Evaluate the structured Rood & Shehab (1990) 7-sign radiographic checklist.
 */
export function evaluateRoodShehabChecklist(selectedIds = []) {
  const selected = new Set(Array.isArray(selectedIds) ? selectedIds : []);
  const signs = ROOD_SHEHAB_SIGNS.map((sign) => {
    const present = selected.has(sign.id);
    return {
      id: sign.id,
      label: sign.label,
      category: sign.category,
      present,
      status: present ? "Present" : "Not marked",
    };
  });
  const positiveIds = signs.filter((s) => s.present).map((s) => s.id);
  return {
    signs,
    positiveIds,
    positiveCount: positiveIds.length,
    totalCount: signs.length,
  };
}

/**
 * Check landmark X-coordinate consistency against chosen tooth FDI (#48 lower right vs #38 lower left).
 * Emits a warning if landmarks sit on the opposite side of patient midline (x < -5 mm for #48 or x > +5 mm for #38).
 */
export function checkToothSideConsistency(landmarks, toothFdi) {
  const fdi = String(toothFdi || DEFAULTS.toothFdi);
  const xs = POINT_LANDMARK_IDS.map((id) => landmarks[id][0]);
  const meanX = xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const warnings = [];
  if (fdi === "48" && meanX < -5) {
    warnings.push(
      `Heuristic tooth-side notice (assuming scanner X = 0 approximates patient midline): FDI #48 (mandibular right) is selected, but landmarks average X = ${meanX.toFixed(1)} mm. Verify tooth FDI selection (38 vs 48) if buccal/lingual orientation appears inverted.`,
    );
  } else if (fdi === "38" && meanX > 5) {
    warnings.push(
      `Heuristic tooth-side notice (assuming scanner X = 0 approximates patient midline): FDI #38 (mandibular left) is selected, but landmarks average X = ${meanX.toFixed(1)} mm. Verify tooth FDI selection (38 vs 48) if buccal/lingual orientation appears inverted.`,
    );
  }
  return warnings;
}

/**
 * Compute full 3D third molar anatomical proximity and impaction assessment from validated landmarks & settings.
 */
export function computeThirdMolarAnalysis({
  landmarks,
  toothFdi = DEFAULTS.toothFdi,
  canalRadiusMm = DEFAULTS.canalRadiusMm,
  roodSignIds = [],
  volumeWarnings = [],
}) {
  const cleanLandmarks = validateLandmarks(landmarks);
  const radius = Number(canalRadiusMm);
  if (!Number.isFinite(radius) || radius < 0.5 || radius > 5.0) {
    throw new Error("Mandibular canal radius must be between 0.5 and 5.0 mm.");
  }

  const frame = computeToothFrame(cleanLandmarks, toothFdi);
  const vM3 = sub3(cleanLandmarks.m3CrownCenterMm, cleanLandmarks.m3ApexMm);
  const compMes = dot3(vM3, frame.uMes);
  const compSup = dot3(vM3, frame.uSup);
  const winterAngleDeg = (Math.atan2(compMes, compSup) * 180) / Math.PI;

  const winter = classifyWinterAngulation(winterAngleDeg);
  const pellGregoryLevel = classifyPellGregoryLevel(cleanLandmarks, frame.uSup);
  const pellGregoryClass = classifyPellGregoryClassAndGanss(cleanLandmarks, frame.uMes);
  const canal = computeCanalClearance(
    cleanLandmarks.m3ApexMm,
    cleanLandmarks.canalPointsMm,
    radius,
    frame,
  );
  const roodShehab = evaluateRoodShehabChecklist(roodSignIds);
  const warnings = [
    ...(Array.isArray(volumeWarnings) ? volumeWarnings : []),
    ...checkToothSideConsistency(cleanLandmarks, toothFdi),
  ];

  const measures = [
    {
      id: "winter_angulation",
      label: "Winter's Angulation",
      group: "Impaction angulation",
      value: winter.angleDeg,
      unit: "deg",
      status: winter.classification,
      citation: "Winter (1926)",
    },
    {
      id: "pell_gregory_level_depth",
      label: "Depth below M2 occlusal plane",
      group: "Pell & Gregory vertical level",
      value: pellGregoryLevel.depthBelowOcclusalMm,
      unit: "mm",
      status: `Level ${pellGregoryLevel.level}`,
      citation: "Pell & Gregory (1933)",
    },
    {
      id: "pell_gregory_height_above_cej",
      label: "Height above M2 CEJ",
      group: "Pell & Gregory vertical level",
      value: pellGregoryLevel.heightAboveCejMm,
      unit: "mm",
      status: `Level ${pellGregoryLevel.level}`,
      citation: "Pell & Gregory (1933)",
    },
    {
      id: "retromolar_space",
      label: "Retromolar space (M2 distal to ramus)",
      group: "Pell & Gregory ramus class",
      value: pellGregoryClass.retromolarSpaceMm,
      unit: "mm",
      status: `Class ${pellGregoryClass.ramusClass}`,
      citation: "Pell & Gregory (1933)",
    },
    {
      id: "m3_crown_width",
      label: "M3 mesiodistal crown width",
      group: "Pell & Gregory ramus class",
      value: pellGregoryClass.m3CrownWidthMm,
      unit: "mm",
      status: `Class ${pellGregoryClass.ramusClass}`,
      citation: "Ganss et al. (1993)",
    },
    {
      id: "ganss_ratio",
      label: "Ganss eruption space ratio",
      group: "Eruption prognosis",
      value: pellGregoryClass.ganssRatio,
      unit: "ratio",
      status: pellGregoryClass.ganssPrognosis,
      citation: "Ganss et al. (1993)",
    },
    {
      id: "canal_centerline_distance",
      label: "3D M3 apex to canal centerline",
      group: "Mandibular canal clearance",
      value: canal.centerlineDistanceMm,
      unit: "mm",
      status: canal.canalPosition,
      citation: "Tantanapornkul et al. (2007)",
    },
    {
      id: "canal_wall_clearance",
      label: "3D M3 apex to canal outer wall",
      group: "Mandibular canal clearance",
      value: canal.wallClearanceMm,
      unit: "mm",
      status: canal.proximityTier,
      citation: "Tantanapornkul et al. (2007)",
    },
    {
      id: "canal_buccal_offset",
      label: "Canal buccal (+)/lingual (−) offset",
      group: "Mandibular canal topography",
      value: canal.buccalOffsetMm,
      unit: "mm",
      status: canal.canalPosition,
      citation: "Tantanapornkul et al. (2007)",
    },
    {
      id: "canal_superior_offset",
      label: "Canal superior (+)/inferior (−) offset",
      group: "Mandibular canal topography",
      value: canal.superiorOffsetMm,
      unit: "mm",
      status: canal.canalPosition,
      citation: "Tantanapornkul et al. (2007)",
    },
    {
      id: "rood_shehab_positive_count",
      label: "Rood & Shehab positive signs",
      group: "Radiographic IAN signs",
      value: roodShehab.positiveCount,
      unit: "count",
      status: `${roodShehab.positiveCount} / ${roodShehab.totalCount} signs`,
      citation: "Rood & Shehab (1990)",
    },
  ];

  return {
    toothFdi: String(toothFdi),
    frame,
    winter,
    pellGregory: {
      level: pellGregoryLevel.level,
      levelDescription: pellGregoryLevel.description,
      depthBelowOcclusalMm: pellGregoryLevel.depthBelowOcclusalMm,
      heightAboveCejMm: pellGregoryLevel.heightAboveCejMm,
      ramusClass: pellGregoryClass.ramusClass,
      classDescription: pellGregoryClass.description,
      retromolarSpaceMm: pellGregoryClass.retromolarSpaceMm,
      m3CrownWidthMm: pellGregoryClass.m3CrownWidthMm,
      ganssRatio: pellGregoryClass.ganssRatio,
      ganssPrognosis: pellGregoryClass.ganssPrognosis,
      code: `${pellGregoryClass.ramusClass}${pellGregoryLevel.level}`,
    },
    canal,
    roodShehab,
    landmarks: cleanLandmarks,
    measures,
    warnings,
    disclaimer: APP.disclaimer,
  };
}

function projectPointToOblique(pointMm, slice) {
  const delta = sub3(pointMm, slice.centerMm);
  const col = (slice.width - 1) * 0.5 + dot3(delta, slice.uAxisMm) / slice.stepMm;
  const row = (slice.height - 1) * 0.5 + dot3(delta, slice.vAxisMm) / slice.stepMm;
  const outOfPlaneMm = dot3(delta, slice.nAxisMm);
  return { col, row, outOfPlaneMm };
}

function projectLandmarksToSlice(landmarks, closestCanalPointMm, slice) {
  const points = {};
  for (const id of POINT_LANDMARK_IDS) {
    points[id] = projectPointToOblique(landmarks[id], slice);
  }
  const canal = landmarks.canalPointsMm.map((pt) => projectPointToOblique(pt, slice));
  const closestCanal = projectPointToOblique(closestCanalPointMm, slice);
  return { points, canal, closestCanal };
}

/**
 * Extract the 3 oblique anatomical assessment planes via extractObliqueSlice:
 *  1. Sagittal M2/M3 tooth plane: u = +uMes (distal->mesial), v = -uSup (superior->inferior)
 *  2. Cross-Sectional M3/IAN plane: u = +uBuccal (lingual->buccal), v = -uSup (superior->inferior)
 *  3. Axial M3/canal plane: u = +uBuccal, v = -uMes (mesial at top)
 */
export function extractThirdMolarObliqueSlices(vol, landmarks, analysis) {
  const { uMes, uSup, uBuccal } = analysis.frame;
  const negSup = scale3(uSup, -1);
  const negMes = scale3(uMes, -1);

  const sagCenter = [
    (landmarks.m2CejMm[0] + landmarks.m3ApexMm[0]) * 0.5,
    (landmarks.m2CejMm[1] + landmarks.m3ApexMm[1]) * 0.5,
    (landmarks.m2CejMm[2] + landmarks.m3ApexMm[2]) * 0.5,
  ];
  const sagittal = extractObliqueSlice(vol, {
    centerMm: sagCenter,
    uAxisMm: uMes,
    vAxisMm: negSup,
    widthPx: 160,
    heightPx: 128,
    stepMm: 0.25,
    slabThicknessMm: 0,
    fillValue: -1000,
  });

  const crossCenter = [
    (landmarks.m3ApexMm[0] + analysis.canal.closestCanalPointMm[0]) * 0.5,
    (landmarks.m3ApexMm[1] + analysis.canal.closestCanalPointMm[1]) * 0.5,
    (landmarks.m3ApexMm[2] + analysis.canal.closestCanalPointMm[2]) * 0.5,
  ];
  const crossSection = extractObliqueSlice(vol, {
    centerMm: crossCenter,
    uAxisMm: uBuccal,
    vAxisMm: negSup,
    widthPx: 128,
    heightPx: 128,
    stepMm: 0.2,
    slabThicknessMm: 0,
    fillValue: -1000,
  });

  const axialCenter = [
    landmarks.m3ApexMm[0],
    (landmarks.m2CejMm[1] + landmarks.m3ApexMm[1]) * 0.5,
    landmarks.m3ApexMm[2],
  ];
  const axial = extractObliqueSlice(vol, {
    centerMm: axialCenter,
    uAxisMm: uBuccal,
    vAxisMm: negMes,
    widthPx: 144,
    heightPx: 144,
    stepMm: 0.25,
    slabThicknessMm: 0,
    fillValue: -1000,
  });

  return {
    sagittal: {
      ...sagittal,
      projections: projectLandmarksToSlice(landmarks, analysis.canal.closestCanalPointMm, sagittal),
    },
    crossSection: {
      ...crossSection,
      canalRadiusPx: analysis.canal.canalRadiusMm / crossSection.stepMm,
      projections: projectLandmarksToSlice(
        landmarks,
        analysis.canal.closestCanalPointMm,
        crossSection,
      ),
    },
    axial: {
      ...axial,
      projections: projectLandmarksToSlice(landmarks, analysis.canal.closestCanalPointMm, axial),
    },
  };
}
