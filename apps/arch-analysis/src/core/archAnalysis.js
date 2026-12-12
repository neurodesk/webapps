// Pure 3D digital dental model orthodontic analysis engine:
// - Bolton (1958) Anterior (77.2 ± 1.65%) & Overall (91.3 ± 1.91%) tooth-size ratios and excess/deficiency
// - Little's (1975) Irregularity Index (horizontal occlusal-plane displacement sum across 5 lower anterior contacts)
// - Transverse intercanine & intermolar arch widths, arch perimeter & space discrepancy (ALD)
// - Rotation-invariant Curve of Spee sagittal depth measured in the landmark-defined anatomical occlusal frame
// - Strict provenance gating: unplaced landmarks and unmeasured widths return null ("not measured")
//
// Pure DOM-free module; runs identically in Node tests and browsers.

import {
  buildCsv,
  buildProvenanceReport,
  DENTAL_DISCLAIMER,
  fitPlaneLeastSquares,
} from "@neurodesk/dental-core";
import {
  APP,
  LOWER_ANT6_FDIS,
  LOWER_FDIS,
  UPPER_ANT6_FDIS,
  UPPER_FDIS,
  validateToothWidths,
} from "../config.js";

const BOLTON_ANTERIOR_MEAN = 77.2;
const BOLTON_ANTERIOR_SD = 1.65;
const BOLTON_OVERALL_MEAN = 91.3;
const BOLTON_OVERALL_SD = 1.91;

function dist3(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function norm3(v) {
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 1e-12 ? [v[0] / len, v[1] / len, v[2] / len] : [0, 0, 1];
}

/**
 * Derive mesiodistal tooth widths directly from placed 3D mesial and distal contact points.
 */
export function deriveToothWidthsFromLandmarks(upperLandmarks = {}, lowerLandmarks = {}) {
  const widths = {};
  for (const [fdi, lm] of [...Object.entries(upperLandmarks), ...Object.entries(lowerLandmarks)]) {
    if (lm?.mesial && lm?.distal) {
      const w = dist3(lm.mesial, lm.distal);
      if (Number.isFinite(w) && w >= 2.0 && w <= 20.0) {
        widths[fdi] = Number(w.toFixed(3));
      }
    }
  }
  return widths;
}

/**
 * Compute Bolton (1958) Anterior and Overall tooth-size ratios and excess/deficiency in mm.
 * Supports partial width tables: returns null for ratios whose required teeth are unmeasured.
 */
export function computeBoltonAnalysis(toothWidths, { allowPartial = false } = {}) {
  const widths = validateToothWidths(toothWidths, { allowPartial });

  const hasAllAnt6 =
    UPPER_ANT6_FDIS.every((f) => widths[f] !== null) &&
    LOWER_ANT6_FDIS.every((f) => widths[f] !== null);
  const hasAll12 =
    UPPER_FDIS.every((f) => widths[f] !== null) &&
    LOWER_FDIS.every((f) => widths[f] !== null);

  let anterior = {
    maxillaryAnt6Mm: null,
    mandibularAnt6Mm: null,
    anteriorRatioPct: null,
    anteriorNormPct: BOLTON_ANTERIOR_MEAN,
    anteriorSdPct: BOLTON_ANTERIOR_SD,
    anteriorZScore: null,
    anteriorExcessArch: null,
    anteriorExcessMm: null,
  };
  if (hasAllAnt6) {
    const maxAnt6 = UPPER_ANT6_FDIS.reduce((s, f) => s + widths[f], 0);
    const mandAnt6 = LOWER_ANT6_FDIS.reduce((s, f) => s + widths[f], 0);
    const anteriorRatioPct = (mandAnt6 / maxAnt6) * 100;
    const anteriorExcessArch = anteriorRatioPct >= BOLTON_ANTERIOR_MEAN ? "mandibular" : "maxillary";
    const anteriorExcessMm = anteriorExcessArch === "mandibular"
      ? mandAnt6 - (maxAnt6 * BOLTON_ANTERIOR_MEAN) / 100
      : maxAnt6 - (mandAnt6 * 100) / BOLTON_ANTERIOR_MEAN;
    const antZ = (anteriorRatioPct - BOLTON_ANTERIOR_MEAN) / BOLTON_ANTERIOR_SD;
    anterior = {
      maxillaryAnt6Mm: Number(maxAnt6.toFixed(2)),
      mandibularAnt6Mm: Number(mandAnt6.toFixed(2)),
      anteriorRatioPct: Number(anteriorRatioPct.toFixed(2)),
      anteriorNormPct: BOLTON_ANTERIOR_MEAN,
      anteriorSdPct: BOLTON_ANTERIOR_SD,
      anteriorZScore: Number(antZ.toFixed(2)),
      anteriorExcessArch,
      anteriorExcessMm: Number(Math.abs(anteriorExcessMm).toFixed(2)),
    };
  }

  let overall = {
    maxillaryAll12Mm: null,
    mandibularAll12Mm: null,
    overallRatioPct: null,
    overallNormPct: BOLTON_OVERALL_MEAN,
    overallSdPct: BOLTON_OVERALL_SD,
    overallZScore: null,
    overallExcessArch: null,
    overallExcessMm: null,
  };
  if (hasAll12) {
    const maxAll12 = UPPER_FDIS.reduce((s, f) => s + widths[f], 0);
    const mandAll12 = LOWER_FDIS.reduce((s, f) => s + widths[f], 0);
    const overallRatioPct = (mandAll12 / maxAll12) * 100;
    const overallExcessArch = overallRatioPct >= BOLTON_OVERALL_MEAN ? "mandibular" : "maxillary";
    const overallExcessMm = overallExcessArch === "mandibular"
      ? mandAll12 - (maxAll12 * BOLTON_OVERALL_MEAN) / 100
      : maxAll12 - (mandAll12 * 100) / BOLTON_OVERALL_MEAN;
    const ovZ = (overallRatioPct - BOLTON_OVERALL_MEAN) / BOLTON_OVERALL_SD;
    overall = {
      maxillaryAll12Mm: Number(maxAll12.toFixed(2)),
      mandibularAll12Mm: Number(mandAll12.toFixed(2)),
      overallRatioPct: Number(overallRatioPct.toFixed(2)),
      overallNormPct: BOLTON_OVERALL_MEAN,
      overallSdPct: BOLTON_OVERALL_SD,
      overallZScore: Number(ovZ.toFixed(2)),
      overallExcessArch,
      overallExcessMm: Number(Math.abs(overallExcessMm).toFixed(2)),
    };
  }

  return { ...anterior, ...overall };
}

/**
 * Compute Little's Irregularity Index (1975): sum of the 5 horizontal (occlusal-plane projected)
 * linear displacements between adjacent anatomic contact points of mandibular teeth 43–33.
 */
export function computeLittlesIrregularityIndex(lowerLandmarks, occlusalNormal = [0, 0, 1]) {
  const contactPairs = [
    ["43", "mesial", "42", "distal"],
    ["42", "mesial", "41", "distal"],
    ["41", "mesial", "31", "mesial"],
    ["31", "distal", "32", "mesial"],
    ["32", "distal", "33", "mesial"],
  ];

  const n = norm3(occlusalNormal);
  let totalMm = 0;
  const contacts = [];
  for (const [fA, sideA, fB, sideB] of contactPairs) {
    const pA = lowerLandmarks?.[fA]?.[sideA];
    const pB = lowerLandmarks?.[fB]?.[sideB];
    if (!pA || !pB) {
      return { indexMm: null, category: "not measured (place 43–33 mesial/distal contacts)", contacts: [] };
    }
    const d = sub3(pB, pA);
    // Project displacement onto the occlusal plane (exclude vertical step component per Little 1975)
    const dVert = dot3(d, n);
    const horiz = [d[0] - dVert * n[0], d[1] - dVert * n[1], d[2] - dVert * n[2]];
    const gapMm = Math.hypot(horiz[0], horiz[1], horiz[2]);
    totalMm += gapMm;
    contacts.push({ pair: `${fA}–${fB}`, displacementMm: Number(gapMm.toFixed(2)) });
  }

  let category = "Ideal alignment (0–1 mm)";
  if (totalMm >= 10) category = "Very severe irregularity (>= 10 mm)";
  else if (totalMm >= 7) category = "Severe irregularity (7–9.9 mm)";
  else if (totalMm >= 4) category = "Moderate irregularity (4–6.9 mm)";
  else if (totalMm >= 1) category = "Minimal irregularity (1–3.9 mm)";

  return {
    indexMm: Number(totalMm.toFixed(2)),
    category,
    contacts,
  };
}

/**
 * Orient the PCA occlusal plane normal consistently superiorly (+occlusal for lower arch)
 * using purely landmark-defined anatomical axes so Curve of Spee is strictly invariant
 * under any 3D rigid rotation (det(R) = +1).
 */
function orientAnatomicalOcclusalNormal(rawNormal, landmarks, isUpper) {
  const incR = landmarks?.[isUpper ? "11" : "41"]?.cusp;
  const incL = landmarks?.[isUpper ? "21" : "31"]?.cusp;
  const molR = landmarks?.[isUpper ? "16" : "46"]?.cusp;
  const molL = landmarks?.[isUpper ? "26" : "36"]?.cusp;
  if (!incR || !incL || !molR || !molL) return rawNormal;

  const antMid = [0.5 * (incR[0] + incL[0]), 0.5 * (incR[1] + incL[1]), 0.5 * (incR[2] + incL[2])];
  const postMid = [0.5 * (molR[0] + molL[0]), 0.5 * (molR[1] + molL[1]), 0.5 * (molR[2] + molL[2])];
  const vAnt = sub3(antMid, postMid);
  // Right-to-Left vector (in RAS: molR is +X, molL is -X -> vR2L points -X)
  // vAnt (+Y) x vR2L (-X) points +Z (superior), independent of world orientation!
  const vR2L = sub3(molL, molR);
  const superiorHint = cross3(vAnt, vR2L);
  if (Math.hypot(superiorHint[0], superiorHint[1], superiorHint[2]) < 1e-6) return rawNormal;
  return dot3(rawNormal, superiorHint) >= 0
    ? rawNormal
    : [-rawNormal[0], -rawNormal[1], -rawNormal[2]];
}

/**
 * Compute arch widths (intercanine, intermolar), arch perimeter & space discrepancy (ALD),
 * and rotation-invariant Curve of Spee depth (mm) for an arch.
 */
export function computeArchMorphometry(landmarks = {}, toothWidths = {}, arch = "lower") {
  const isUpper = arch === "upper";
  const fdis = isUpper ? UPPER_FDIS : LOWER_FDIS;
  const canineIds = isUpper ? ["13", "23"] : ["43", "33"];
  const molarIds = isUpper ? ["16", "26"] : ["46", "36"];

  const cuspPts = fdis.map((f) => landmarks?.[f]?.cusp).filter(Boolean);
  const rawPlane = cuspPts.length >= 3
    ? fitPlaneLeastSquares(cuspPts)
    : { centroid: [0, 0, 0], normal: [0, 0, 1], rmsMm: 0 };
  const occNormal = cuspPts.length >= 3
    ? orientAnatomicalOcclusalNormal(rawPlane.normal, landmarks, isUpper)
    : null;

  const cR = landmarks?.[canineIds[0]]?.cusp;
  const cL = landmarks?.[canineIds[1]]?.cusp;
  const mR = landmarks?.[molarIds[0]]?.cusp;
  const mL = landmarks?.[molarIds[1]]?.cusp;

  const intercanineWidthMm = cR && cL ? Number(dist3(cR, cL).toFixed(2)) : null;
  const intermolarWidthMm = mR && mL ? Number(dist3(mR, mL).toFixed(2)) : null;

  // Available arch perimeter: requires all 8 segment endpoints placed
  const segIds = isUpper
    ? ["16", "14", "13", "11", "21", "23", "24", "26"]
    : ["46", "44", "43", "41", "31", "33", "34", "36"];
  const segPts = segIds.map((id, idx) =>
    idx === 0 || idx === segIds.length - 1 ? landmarks?.[id]?.mesial : landmarks?.[id]?.cusp,
  );
  const hasPerimeter = segPts.every(Boolean);
  let availablePerimeterMm = null;
  if (hasPerimeter) {
    let sum = 0;
    for (let i = 0; i < segPts.length - 1; i++) {
      sum += dist3(segPts[i], segPts[i + 1]);
    }
    availablePerimeterMm = Number(sum.toFixed(2));
  }

  const requiredIds = fdis.slice(1, 11); // 10 teeth mesial to first molars (5..5)
  const hasAllRequiredWidths = requiredIds.every((f) => Number.isFinite(Number(toothWidths?.[f])) && toothWidths[f] !== null);
  const requiredSpaceMm = hasAllRequiredWidths
    ? Number(requiredIds.reduce((s, f) => s + Number(toothWidths[f]), 0).toFixed(2))
    : null;
  const archLengthDiscrepancyMm =
    availablePerimeterMm !== null && requiredSpaceMm !== null
      ? Number((availablePerimeterMm - requiredSpaceMm).toFixed(2))
      : null;

  // Rotation-invariant Curve of Spee measured perpendicular to the landmark-defined occlusal plane
  let speeRightMm = null;
  let speeLeftMm = null;
  let speeMeanMm = null;
  let speeReference = null;
  if (!isUpper && occNormal) {
    const incR = landmarks?.["41"]?.cusp;
    const incL = landmarks?.["31"]?.cusp;
    const postR = landmarks?.["47"]?.cusp || mR;
    const postL = landmarks?.["37"]?.cusp || mL;
    const useSecondMolar = Boolean(landmarks?.["47"]?.cusp && landmarks?.["37"]?.cusp);
    speeReference = useSecondMolar ? "central-incisor-to-second-molar" : "central-incisor-to-first-molar";

    const computeSideSpee = (inc, mol, mids) => {
      if (!inc || !mol) return null;
      const midPts = mids.map((id) => landmarks?.[id]?.cusp).filter(Boolean);
      if (midPts.length === 0) return null;
      const chord = sub3(mol, inc);
      const lenSq = dot3(chord, chord);
      if (lenSq < 1e-6) return null;
      let maxDepth = 0;
      for (const pt of midPts) {
        const t = Math.max(0, Math.min(1, dot3(sub3(pt, inc), chord) / lenSq));
        const onChord = [inc[0] + t * chord[0], inc[1] + t * chord[1], inc[2] + t * chord[2]];
        // Perpendicular depth below the incisor-molar chord along the anatomical occlusal normal
        const depth = dot3(sub3(onChord, pt), occNormal);
        if (depth > maxDepth) maxDepth = depth;
      }
      return maxDepth;
    };

    const rawRight = computeSideSpee(incR, postR, useSecondMolar ? ["46", "45", "44", "43"] : ["45", "44", "43"]);
    const rawLeft = computeSideSpee(incL, postL, useSecondMolar ? ["36", "35", "34", "33"] : ["35", "34", "33"]);
    speeRightMm = rawRight !== null ? Number(rawRight.toFixed(2)) : null;
    speeLeftMm = rawLeft !== null ? Number(rawLeft.toFixed(2)) : null;
    if (rawRight !== null && rawLeft !== null) {
      speeMeanMm = Number(((rawRight + rawLeft) * 0.5).toFixed(2));
    }
  }

  return {
    arch,
    placedToothCount: cuspPts.length,
    intercanineWidthMm,
    intermolarWidthMm,
    availablePerimeterMm,
    requiredSpaceMm,
    archLengthDiscrepancyMm,
    occlusalPlaneNormal: occNormal,
    speeRightMm,
    speeLeftMm,
    speeMeanMm,
    speeReference,
  };
}

/**
 * Run complete 3D study-model arch analysis.
 * Never fabricates measurements for unplaced landmarks or unmeasured tooth widths.
 */
export function computeArchAnalysis({
  upperMesh,
  lowerMesh,
  upperLandmarks = {},
  lowerLandmarks = {},
  toothWidths = {},
  isVerifiedPhantom = false,
}) {
  if (!upperMesh || !lowerMesh) {
    throw new Error("Both upper and lower 3D intraoral scan meshes are required.");
  }

  // Merge 3D mesial-distal measured widths with any explicitly supplied caliper widths
  const derivedWidths = deriveToothWidthsFromLandmarks(upperLandmarks, lowerLandmarks);
  const mergedWidths = {};
  const widthSources = {};
  for (const fdi of [...UPPER_FDIS, ...LOWER_FDIS]) {
    if (derivedWidths[fdi] !== undefined) {
      mergedWidths[fdi] = derivedWidths[fdi];
      widthSources[fdi] = isVerifiedPhantom ? "example-reference" : "measured-3d";
    } else if (toothWidths?.[fdi] !== null && toothWidths?.[fdi] !== undefined && toothWidths?.[fdi] !== "") {
      mergedWidths[fdi] = Number(toothWidths[fdi]);
      widthSources[fdi] = isVerifiedPhantom ? "example-reference" : "manual-caliper";
    } else {
      mergedWidths[fdi] = null;
      widthSources[fdi] = "unmeasured";
    }
  }

  const widths = validateToothWidths(mergedWidths, { allowPartial: true });
  const bolton = computeBoltonAnalysis(widths, { allowPartial: true });
  const upperMorph = computeArchMorphometry(upperLandmarks, widths, "upper");
  const lowerMorph = computeArchMorphometry(lowerLandmarks, widths, "lower");
  const little = computeLittlesIrregularityIndex(
    lowerLandmarks,
    lowerMorph.occlusalPlaneNormal || [0, 0, 1],
  );

  const warnings = [];
  if (!isVerifiedPhantom && (bolton.overallRatioPct === null || little.indexMm === null || lowerMorph.speeMeanMm === null)) {
    warnings.push(
      "Some metrics are marked 'Not measured' until the required 3D cusp and mesial/distal contact landmarks or tooth widths are placed.",
    );
  }
  if (bolton.anteriorZScore !== null && Math.abs(bolton.anteriorZScore) > 2) {
    warnings.push(
      `Bolton anterior ratio (${bolton.anteriorRatioPct}%) is > 2 SD from norm (77.2 ± 1.65%): ${bolton.anteriorExcessMm} mm ${bolton.anteriorExcessArch} excess.`,
    );
  }
  if (bolton.overallZScore !== null && Math.abs(bolton.overallZScore) > 2) {
    warnings.push(
      `Bolton overall ratio (${bolton.overallRatioPct}%) is > 2 SD from norm (91.3 ± 1.91%): ${bolton.overallExcessMm} mm ${bolton.overallExcessArch} excess.`,
    );
  }

  return {
    app: APP.id,
    version: APP.version,
    disclaimer: DENTAL_DISCLAIMER,
    isVerifiedPhantom,
    provenanceStatus: {
      landmarkSource: isVerifiedPhantom ? "example-reference" : "user-placed",
      placedUpperCount: upperMorph.placedToothCount,
      placedLowerCount: lowerMorph.placedToothCount,
      measuredWidthCount: Object.values(widths).filter((v) => v !== null).length,
      widthSources,
    },
    meshes: {
      upper: {
        vertices: upperMesh.vertexCount,
        triangles: upperMesh.triangleCount,
        surfaceAreaMm2: Number(upperMesh.surfaceAreaMm2.toFixed(2)),
      },
      lower: {
        vertices: lowerMesh.vertexCount,
        triangles: lowerMesh.triangleCount,
        surfaceAreaMm2: Number(lowerMesh.surfaceAreaMm2.toFixed(2)),
      },
    },
    bolton,
    little,
    upper: upperMorph,
    lower: lowerMorph,
    toothWidths: widths,
    warnings,
  };
}

export function buildArchAnalysisCsv(result) {
  const rows = [
    ["bolton", "bolton_anterior_ratio", "Bolton anterior ratio (33-43 / 13-23)", result.bolton.anteriorRatioPct ?? "", "%", "77.2 ± 1.65", result.bolton.anteriorZScore ?? "", "Bolton (1958)"],
    ["bolton", "bolton_anterior_excess", `Bolton anterior excess (${result.bolton.anteriorExcessArch ?? "unmeasured"})`, result.bolton.anteriorExcessMm ?? "", "mm", "", "", "Bolton (1958)"],
    ["bolton", "bolton_overall_ratio", "Bolton overall ratio (36-46 / 16-26)", result.bolton.overallRatioPct ?? "", "%", "91.3 ± 1.91", result.bolton.overallZScore ?? "", "Bolton (1958)"],
    ["bolton", "bolton_overall_excess", `Bolton overall excess (${result.bolton.overallExcessArch ?? "unmeasured"})`, result.bolton.overallExcessMm ?? "", "mm", "", "", "Bolton (1958)"],
    ["crowding", "littles_irregularity", "Little's Irregularity Index (mandibular 3-3)", result.little.indexMm ?? "", "mm", "0-1 ideal", "", "Little (1975)"],
    ["widths", "upper_intercanine", "Maxillary intercanine width (13-23)", result.upper.intercanineWidthMm ?? "", "mm", "", "", "Arch morphometry"],
    ["widths", "upper_intermolar", "Maxillary intermolar width (16-26)", result.upper.intermolarWidthMm ?? "", "mm", "", "", "Arch morphometry"],
    ["widths", "lower_intercanine", "Mandibular intercanine width (43-33)", result.lower.intercanineWidthMm ?? "", "mm", "", "", "Arch morphometry"],
    ["widths", "lower_intermolar", "Mandibular intermolar width (46-36)", result.lower.intermolarWidthMm ?? "", "mm", "", "", "Arch morphometry"],
    ["space", "upper_ald", "Maxillary arch-length discrepancy", result.upper.archLengthDiscrepancyMm ?? "", "mm", "", "", "Space analysis"],
    ["space", "lower_ald", "Mandibular arch-length discrepancy", result.lower.archLengthDiscrepancyMm ?? "", "mm", "", "", "Space analysis"],
    ["spee", "curve_of_spee_mean", `Curve of Spee depth (${result.lower.speeReference ?? "anatomical occlusal frame"})`, result.lower.speeMeanMm ?? "", "mm", "1.5-2.0", "", "Andrews (1972)"],
  ];
  return buildCsv(
    ["group", "id", "label", "value", "unit", "reference", "z_score", "citation"],
    rows,
  );
}

export function buildArchReportJson(result, inputs) {
  return buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputs,
    results: result,
  });
}
