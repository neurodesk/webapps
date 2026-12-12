// Pure 3D digital dental model orthodontic analysis engine:
// - Bolton (1958) Anterior (77.2 ± 1.65%) & Overall (91.3 ± 1.91%) tooth-size ratios and excess/deficiency
// - Little's (1975) Irregularity Index (horizontal occlusal-plane displacement sum across 5 lower anterior contacts)
// - Transverse intercanine & intermolar arch widths, arch perimeter & space discrepancy (ALD)
// - Curve of Spee sagittal depth (Andrews 1972)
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
  DEFAULT_TOOTH_WIDTHS_MM,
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

/**
 * Derive default editable parabolic arch landmarks directly from a mesh's bounding box
 * when no verified phantom landmarks or manual picks are supplied.
 */
export function deriveArchLandmarksFromMesh(mesh, arch = "lower") {
  const fdis = arch === "upper" ? UPPER_FDIS : LOWER_FDIS;
  const { min, max, center } = mesh.bounds;
  const widthX = Math.max(20, max[0] - min[0]);
  const depthY = Math.max(15, max[1] - min[1]);
  const zOcc = arch === "upper" ? min[2] + (max[2] - min[2]) * 0.25 : max[2] - (max[2] - min[2]) * 0.2;
  const out = {};

  for (let i = 0; i < fdis.length; i++) {
    const fdi = fdis[i];
    const u = (i + 0.5) / fdis.length;
    const s = (u - 0.5) * 2;
    const x = center[0] + s * (widthX * 0.42);
    const y = min[1] + depthY * 0.15 + depthY * 0.72 * (1 - s * s);
    const tx = widthX * 0.42;
    const ty = -2 * depthY * 0.72 * s;
    const tLen = Math.hypot(tx, ty) || 1;
    const ux = tx / tLen;
    const uy = ty / tLen;
    const w = DEFAULT_TOOTH_WIDTHS_MM[fdi];
    const mesialSign = i < 6 ? 1 : -1;
    out[fdi] = {
      fdi,
      cusp: [Number(x.toFixed(3)), Number(y.toFixed(3)), Number(zOcc.toFixed(3))],
      mesial: [
        Number((x + mesialSign * ux * w * 0.5).toFixed(3)),
        Number((y + mesialSign * uy * w * 0.5).toFixed(3)),
        Number(zOcc.toFixed(3)),
      ],
      distal: [
        Number((x - mesialSign * ux * w * 0.5).toFixed(3)),
        Number((y - mesialSign * uy * w * 0.5).toFixed(3)),
        Number(zOcc.toFixed(3)),
      ],
      widthMm: w,
    };
  }
  return out;
}

/**
 * Compute Bolton (1958) Anterior and Overall tooth-size ratios and excess/deficiency in mm.
 */
export function computeBoltonAnalysis(toothWidths) {
  const widths = validateToothWidths(toothWidths);
  const maxAnt6 = UPPER_ANT6_FDIS.reduce((s, f) => s + widths[f], 0);
  const mandAnt6 = LOWER_ANT6_FDIS.reduce((s, f) => s + widths[f], 0);
  const maxAll12 = UPPER_FDIS.reduce((s, f) => s + widths[f], 0);
  const mandAll12 = LOWER_FDIS.reduce((s, f) => s + widths[f], 0);

  const anteriorRatioPct = (mandAnt6 / maxAnt6) * 100;
  const overallRatioPct = (mandAll12 / maxAll12) * 100;

  // Bolton (1958) exact excess calculation
  const anteriorExcessArch = anteriorRatioPct >= BOLTON_ANTERIOR_MEAN ? "mandibular" : "maxillary";
  const anteriorExcessMm = anteriorExcessArch === "mandibular"
    ? mandAnt6 - (maxAnt6 * BOLTON_ANTERIOR_MEAN) / 100
    : maxAnt6 - (mandAnt6 * 100) / BOLTON_ANTERIOR_MEAN;

  const overallExcessArch = overallRatioPct >= BOLTON_OVERALL_MEAN ? "mandibular" : "maxillary";
  const overallExcessMm = overallExcessArch === "mandibular"
    ? mandAll12 - (maxAll12 * BOLTON_OVERALL_MEAN) / 100
    : maxAll12 - (mandAll12 * 100) / BOLTON_OVERALL_MEAN;

  const antZ = (anteriorRatioPct - BOLTON_ANTERIOR_MEAN) / BOLTON_ANTERIOR_SD;
  const ovZ = (overallRatioPct - BOLTON_OVERALL_MEAN) / BOLTON_OVERALL_SD;

  return {
    maxillaryAnt6Mm: Number(maxAnt6.toFixed(2)),
    mandibularAnt6Mm: Number(mandAnt6.toFixed(2)),
    maxillaryAll12Mm: Number(maxAll12.toFixed(2)),
    mandibularAll12Mm: Number(mandAll12.toFixed(2)),
    anteriorRatioPct: Number(anteriorRatioPct.toFixed(2)),
    anteriorNormPct: BOLTON_ANTERIOR_MEAN,
    anteriorSdPct: BOLTON_ANTERIOR_SD,
    anteriorZScore: Number(antZ.toFixed(2)),
    anteriorExcessArch,
    anteriorExcessMm: Number(Math.abs(anteriorExcessMm).toFixed(2)),
    overallRatioPct: Number(overallRatioPct.toFixed(2)),
    overallNormPct: BOLTON_OVERALL_MEAN,
    overallSdPct: BOLTON_OVERALL_SD,
    overallZScore: Number(ovZ.toFixed(2)),
    overallExcessArch,
    overallExcessMm: Number(Math.abs(overallExcessMm).toFixed(2)),
  };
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

  const nLen = Math.hypot(occlusalNormal[0], occlusalNormal[1], occlusalNormal[2]) || 1;
  const n = [occlusalNormal[0] / nLen, occlusalNormal[1] / nLen, occlusalNormal[2] / nLen];

  let totalMm = 0;
  const contacts = [];
  for (const [fA, sideA, fB, sideB] of contactPairs) {
    const pA = lowerLandmarks?.[fA]?.[sideA];
    const pB = lowerLandmarks?.[fB]?.[sideB];
    if (!pA || !pB) {
      return { indexMm: null, category: "incomplete", contacts: [] };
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
 * Compute arch widths (intercanine, intermolar), arch perimeter & space discrepancy (ALD),
 * and Curve of Spee depth (mm) for an arch.
 */
export function computeArchMorphometry(landmarks, toothWidths, arch = "lower") {
  const isUpper = arch === "upper";
  const fdis = isUpper ? UPPER_FDIS : LOWER_FDIS;
  const canineIds = isUpper ? ["13", "23"] : ["43", "33"];
  const molarIds = isUpper ? ["16", "26"] : ["46", "36"];

  const cuspPts = fdis.map((f) => landmarks?.[f]?.cusp).filter(Boolean);
  const occPlane = cuspPts.length >= 3
    ? fitPlaneLeastSquares(cuspPts)
    : { centroid: [0, 0, 0], normal: [0, 0, 1], rmsMm: 0 };

  const cR = landmarks?.[canineIds[0]]?.cusp;
  const cL = landmarks?.[canineIds[1]]?.cusp;
  const mR = landmarks?.[molarIds[0]]?.cusp;
  const mL = landmarks?.[molarIds[1]]?.cusp;

  const intercanineWidthMm = cR && cL ? Number(dist3(cR, cL).toFixed(2)) : null;
  const intermolarWidthMm = mR && mL ? Number(dist3(mR, mL).toFixed(2)) : null;

  // Available arch perimeter: segmented polyline from mesial of right 6 -> canines -> central midline -> mesial of left 6
  const segIds = isUpper
    ? ["16", "14", "13", "11", "21", "23", "24", "26"]
    : ["46", "44", "43", "41", "31", "33", "34", "36"];
  let availablePerimeterMm = 0;
  for (let i = 0; i < segIds.length - 1; i++) {
    const a = i === 0 ? landmarks?.[segIds[i]]?.mesial : landmarks?.[segIds[i]]?.cusp;
    const b = i + 1 === segIds.length - 1 ? landmarks?.[segIds[i + 1]]?.mesial : landmarks?.[segIds[i + 1]]?.cusp;
    if (a && b) availablePerimeterMm += dist3(a, b);
  }
  const requiredIds = fdis.slice(1, 11); // 10 teeth mesial to first molars (5..5)
  const requiredSpaceMm = requiredIds.reduce((s, f) => s + (Number(toothWidths[f]) || 0), 0);
  const archLengthDiscrepancyMm = Number((availablePerimeterMm - requiredSpaceMm).toFixed(2));

  // Curve of Spee (deepest inferior deviation of premolar/molar buccal cusps below incisor-molar plane)
  let speeRightMm = 0;
  let speeLeftMm = 0;
  if (!isUpper) {
    const incR = landmarks?.["41"]?.cusp;
    const incL = landmarks?.["31"]?.cusp;
    const computeSideSpee = (inc, mol, mids) => {
      if (!inc || !mol) return 0;
      const lineDir = sub3(mol, inc);
      const lenSq = dot3(lineDir, lineDir);
      if (lenSq < 1e-6) return 0;
      let maxDepth = 0;
      for (const id of mids) {
        const pt = landmarks?.[id]?.cusp;
        if (!pt) continue;
        const t = Math.max(0, Math.min(1, dot3(sub3(pt, inc), lineDir) / lenSq));
        const zOnLine = inc[2] + t * lineDir[2];
        const depth = zOnLine - pt[2]; // positive when premolar/molar sits below incisor-molar line
        if (depth > maxDepth) maxDepth = depth;
      }
      return Number(maxDepth.toFixed(2));
    };
    speeRightMm = computeSideSpee(incR, mR, ["45", "44", "43"]);
    speeLeftMm = computeSideSpee(incL, mL, ["35", "34", "33"]);
  }

  return {
    arch,
    intercanineWidthMm,
    intermolarWidthMm,
    availablePerimeterMm: Number(availablePerimeterMm.toFixed(2)),
    requiredSpaceMm: Number(requiredSpaceMm.toFixed(2)),
    archLengthDiscrepancyMm,
    occlusalPlaneNormal: occPlane.normal,
    speeRightMm: isUpper ? null : speeRightMm,
    speeLeftMm: isUpper ? null : speeLeftMm,
    speeMeanMm: isUpper ? null : Number(((speeRightMm + speeLeftMm) * 0.5).toFixed(2)),
  };
}

/**
 * Run complete 3D study-model arch analysis.
 */
export function computeArchAnalysis({
  upperMesh,
  lowerMesh,
  upperLandmarks,
  lowerLandmarks,
  toothWidths,
  isVerifiedPhantom = false,
}) {
  if (!upperMesh || !lowerMesh) {
    throw new Error("Both upper and lower 3D intraoral scan meshes are required.");
  }
  const widths = validateToothWidths(toothWidths);
  const bolton = computeBoltonAnalysis(widths);
  const upperMorph = computeArchMorphometry(upperLandmarks, widths, "upper");
  const lowerMorph = computeArchMorphometry(lowerLandmarks, widths, "lower");
  const little = computeLittlesIrregularityIndex(lowerLandmarks, lowerMorph.occlusalPlaneNormal);

  const warnings = [];
  if (!isVerifiedPhantom) {
    warnings.push(
      "Review and verify mesiodistal tooth widths and 3D cusp landmarks on user-uploaded meshes before clinical interpretation.",
    );
  }
  if (Math.abs(bolton.anteriorZScore) > 2) {
    warnings.push(
      `Bolton anterior ratio (${bolton.anteriorRatioPct}%) is > 2 SD from norm (77.2 ± 1.65%): ${bolton.anteriorExcessMm} mm ${bolton.anteriorExcessArch} excess.`,
    );
  }
  if (Math.abs(bolton.overallZScore) > 2) {
    warnings.push(
      `Bolton overall ratio (${bolton.overallRatioPct}%) is > 2 SD from norm (91.3 ± 1.91%): ${bolton.overallExcessMm} mm ${bolton.overallExcessArch} excess.`,
    );
  }

  return {
    app: APP.id,
    version: APP.version,
    disclaimer: DENTAL_DISCLAIMER,
    isVerifiedPhantom,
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
    ["bolton", "bolton_anterior_ratio", "Bolton anterior ratio (33-43 / 13-23)", result.bolton.anteriorRatioPct, "%", "77.2 ± 1.65", result.bolton.anteriorZScore, "Bolton (1958)"],
    ["bolton", "bolton_anterior_excess", `Bolton anterior excess (${result.bolton.anteriorExcessArch})`, result.bolton.anteriorExcessMm, "mm", "", "", "Bolton (1958)"],
    ["bolton", "bolton_overall_ratio", "Bolton overall ratio (36-46 / 16-26)", result.bolton.overallRatioPct, "%", "91.3 ± 1.91", result.bolton.overallZScore, "Bolton (1958)"],
    ["bolton", "bolton_overall_excess", `Bolton overall excess (${result.bolton.overallExcessArch})`, result.bolton.overallExcessMm, "mm", "", "", "Bolton (1958)"],
    ["crowding", "littles_irregularity", "Little's Irregularity Index (mandibular 3-3)", result.little.indexMm ?? "", "mm", "0-1 ideal", "", "Little (1975)"],
    ["widths", "upper_intercanine", "Maxillary intercanine width (13-23)", result.upper.intercanineWidthMm ?? "", "mm", "", "", "Arch morphometry"],
    ["widths", "upper_intermolar", "Maxillary intermolar width (16-26)", result.upper.intermolarWidthMm ?? "", "mm", "", "", "Arch morphometry"],
    ["widths", "lower_intercanine", "Mandibular intercanine width (43-33)", result.lower.intercanineWidthMm ?? "", "mm", "", "", "Arch morphometry"],
    ["widths", "lower_intermolar", "Mandibular intermolar width (46-36)", result.lower.intermolarWidthMm ?? "", "mm", "", "", "Arch morphometry"],
    ["space", "upper_ald", "Maxillary arch-length discrepancy", result.upper.archLengthDiscrepancyMm, "mm", "", "", "Space analysis"],
    ["space", "lower_ald", "Mandibular arch-length discrepancy", result.lower.archLengthDiscrepancyMm, "mm", "", "", "Space analysis"],
    ["spee", "curve_of_spee_mean", "Curve of Spee depth (mean L/R)", result.lower.speeMeanMm ?? "", "mm", "1.5-2.0", "", "Andrews (1972)"],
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
