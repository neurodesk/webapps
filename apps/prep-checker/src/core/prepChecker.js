// Pure 3D prosthodontic crown preparation analyzer:
// - Path-of-insertion draft angle analysis (axial wall taper & Goodacre et al. 2001 TOC 10–20°)
// - Negative-draft undercut surface detection, undercut area (mm²), and worst overhang angle
// - Per-quadrant (Buccal / Lingual / Mesial / Distal) axial taper summary
// - Optional opposing-antagonist occlusal reduction clearance via BVH closest-point distance
// - Exports color-coded taper/undercut PLY, CSV metrics, and JSON provenance

import {
  buildCsv,
  buildEulerRotation3,
  buildMeshBvh,
  buildProvenanceReport,
  DENTAL_DISCLAIMER,
  encodeAsciiPly,
  queryClosestPoint,
  scalarsToVertexColors,
} from "@neurodesk/dental-core";
import { APP, readPrepSettings } from "../config.js";

const AXIAL_SIN_LIMIT = Math.sin((65 * Math.PI) / 180);
const OCCLUSAL_SIN_MIN = Math.sin((45 * Math.PI) / 180);
const RAD_TO_DEG = 180 / Math.PI;

function computePathAxis(tiltXDeg, tiltYDeg) {
  const R = buildEulerRotation3(0, tiltYDeg, tiltXDeg);
  // Rotate +Z axis [0, 0, 1] by R
  const ax = R[2];
  const ay = R[5];
  const az = R[8];
  const len = Math.hypot(ax, ay, az) || 1;
  return [ax / len, ay / len, az / len];
}

export function computeCrownPrepAnalysis({ prepMesh, opposingMesh = null, settings = {} }) {
  if (!prepMesh) {
    throw new Error("A 3D prepared tooth mesh (STL, PLY, or OBJ) is required.");
  }
  const cfg = readPrepSettings(settings);
  const pAxis = computePathAxis(cfg.pathTiltXDeg, cfg.pathTiltYDeg);
  const center = prepMesh.bounds.center;

  const { vertices, indices, vertexNormals, faceNormals, vertexCount, triangleCount } = prepMesh;

  // Per-vertex draft angle (deg) for color mapping
  const vertexDraftDeg = new Float32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) {
    const dot =
      vertexNormals[i * 3] * pAxis[0] +
      vertexNormals[i * 3 + 1] * pAxis[1] +
      vertexNormals[i * 3 + 2] * pAxis[2];
    const clamped = Math.max(-1, Math.min(1, dot));
    vertexDraftDeg[i] = Math.asin(clamped) * RAD_TO_DEG;
  }

  let axialAreaMm2 = 0;
  let positiveAxialAreaMm2 = 0;
  let positiveDraftWeightedSum = 0;
  let undercutAreaMm2 = 0;
  let worstUndercutDeg = 0;
  let occlusalAreaMm2 = 0;

  const quadrants = {
    buccal: { area: 0, weightedDeg: 0, undercutArea: 0 },
    lingual: { area: 0, weightedDeg: 0, undercutArea: 0 },
    mesial: { area: 0, weightedDeg: 0, undercutArea: 0 },
    distal: { area: 0, weightedDeg: 0, undercutArea: 0 },
  };

  for (let t = 0; t < triangleCount; t++) {
    const i0 = indices[t * 3] * 3;
    const i1 = indices[t * 3 + 1] * 3;
    const i2 = indices[t * 3 + 2] * 3;
    const ax = vertices[i0]; const ay = vertices[i0 + 1]; const az = vertices[i0 + 2];
    const bx = vertices[i1]; const by = vertices[i1 + 1]; const bz = vertices[i1 + 2];
    const cx = vertices[i2]; const cy = vertices[i2 + 1]; const cz = vertices[i2 + 2];

    const nx = (by - ay) * (cz - az) - (bz - az) * (cy - ay);
    const ny = (bz - az) * (cx - ax) - (bx - ax) * (cz - az);
    const nz = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    const area = 0.5 * Math.hypot(nx, ny, nz);
    if (area < 1e-9) continue;

    const fnx = faceNormals[t * 3];
    const fny = faceNormals[t * 3 + 1];
    const fnz = faceNormals[t * 3 + 2];
    const dot = Math.max(-1, Math.min(1, fnx * pAxis[0] + fny * pAxis[1] + fnz * pAxis[2]));

    if (dot >= OCCLUSAL_SIN_MIN) {
      occlusalAreaMm2 += area;
    }

    if (Math.abs(dot) < AXIAL_SIN_LIMIT) {
      const draftDeg = Math.asin(dot) * RAD_TO_DEG;
      axialAreaMm2 += area;

      const fx = (ax + bx + cx) / 3 - center[0];
      const fy = (ay + by + cy) / 3 - center[1];
      const qKey = Math.abs(fx) >= Math.abs(fy)
        ? (fx >= 0 ? "mesial" : "distal")
        : (fy >= 0 ? "buccal" : "lingual");

      if (draftDeg < -0.5) {
        undercutAreaMm2 += area;
        quadrants[qKey].undercutArea += area;
        if (draftDeg < worstUndercutDeg) worstUndercutDeg = draftDeg;
      } else {
        positiveAxialAreaMm2 += area;
        positiveDraftWeightedSum += draftDeg * area;
        quadrants[qKey].area += area;
        quadrants[qKey].weightedDeg += draftDeg * area;
      }
    }
  }

  const meanWallTaperDeg = positiveAxialAreaMm2 > 1e-6
    ? positiveDraftWeightedSum / positiveAxialAreaMm2
    : 0;
  const totalOcclusalConvergenceDeg = meanWallTaperDeg * 2;
  const undercutPct = axialAreaMm2 > 1e-6 ? (undercutAreaMm2 / axialAreaMm2) * 100 : 0;

  // Optional occlusal reduction clearance against opposing antagonist
  let clearance = {
    evaluated: false,
    minClearanceMm: null,
    meanClearanceMm: null,
    insufficientReductionPct: null,
  };
  if (opposingMesh) {
    const oppBvh = buildMeshBvh(opposingMesh);
    let minClear = Infinity;
    let sumClear = 0;
    let countOcc = 0;
    let underClear = 0;
    for (let i = 0; i < vertexCount; i++) {
      const dot =
        vertexNormals[i * 3] * pAxis[0] +
        vertexNormals[i * 3 + 1] * pAxis[1] +
        vertexNormals[i * 3 + 2] * pAxis[2];
      if (dot < OCCLUSAL_SIN_MIN) continue;
      const hit = queryClosestPoint(oppBvh, [
        vertices[i * 3],
        vertices[i * 3 + 1],
        vertices[i * 3 + 2],
      ]);
      countOcc++;
      sumClear += hit.signedDistance;
      if (hit.signedDistance < minClear) minClear = hit.signedDistance;
      if (hit.signedDistance < cfg.minClearanceMm) underClear++;
    }
    if (countOcc > 0) {
      clearance = {
        evaluated: true,
        minClearanceMm: Number(minClear.toFixed(3)),
        meanClearanceMm: Number((sumClear / countOcc).toFixed(3)),
        insufficientReductionPct: Number(((underClear / countOcc) * 100).toFixed(1)),
      };
    }
  }

  const tocInIdealRange =
    totalOcclusalConvergenceDeg >= cfg.idealTocMinDeg &&
    totalOcclusalConvergenceDeg <= cfg.idealTocMaxDeg;

  const warnings = [];
  if (undercutAreaMm2 > 0.25) {
    warnings.push(
      `Undercut detected along path of insertion: ${undercutAreaMm2.toFixed(2)} mm² (${undercutPct.toFixed(1)}% of axial wall, worst ${worstUndercutDeg.toFixed(1)}°).`,
    );
  }
  if (!tocInIdealRange) {
    warnings.push(
      `Estimated TOC (${totalOcclusalConvergenceDeg.toFixed(1)}°) is outside the Goodacre et al. (2001) target range (${cfg.idealTocMinDeg}–${cfg.idealTocMaxDeg}°).`,
    );
  }
  if (clearance.evaluated && clearance.minClearanceMm < cfg.minClearanceMm) {
    warnings.push(
      `Minimum occlusal clearance (${clearance.minClearanceMm.toFixed(2)} mm) is below target reduction (${cfg.minClearanceMm.toFixed(2)} mm).`,
    );
  }

  const vertexColors = scalarsToVertexColors(vertexDraftDeg, -10, 25, "taper");
  const taperPlyBytes = encodeAsciiPly(prepMesh, {
    vertexColors,
    scalars: vertexDraftDeg,
    scalarName: "draft_deg",
    comment: "NeuroDesk Prep Checker axial wall draft angle (deg; negative = undercut)",
  });

  const quadrantSummary = Object.fromEntries(
    Object.entries(quadrants).map(([k, q]) => [
      k,
      {
        meanWallTaperDeg: q.area > 1e-6 ? Number((q.weightedDeg / q.area).toFixed(2)) : null,
        undercutAreaMm2: Number(q.undercutArea.toFixed(2)),
      },
    ]),
  );

  return {
    app: APP.id,
    version: APP.version,
    disclaimer: DENTAL_DISCLAIMER,
    settings: cfg,
    pathAxis: pAxis.map((v) => Number(v.toFixed(4))),
    vertexDraftDeg,
    vertexColors,
    taperPlyBytes,
    metrics: {
      meanWallTaperDeg: Number(meanWallTaperDeg.toFixed(2)),
      totalOcclusalConvergenceDeg: Number(totalOcclusalConvergenceDeg.toFixed(2)),
      tocInIdealRange,
      axialAreaMm2: Number(axialAreaMm2.toFixed(2)),
      occlusalAreaMm2: Number(occlusalAreaMm2.toFixed(2)),
      undercutAreaMm2: Number(undercutAreaMm2.toFixed(2)),
      undercutPct: Number(undercutPct.toFixed(1)),
      worstUndercutDeg: Number(worstUndercutDeg.toFixed(2)),
      hasUndercut: undercutAreaMm2 > 0.25,
    },
    quadrants: quadrantSummary,
    clearance,
    warnings,
  };
}

export function buildPrepCheckerCsv(result) {
  const m = result.metrics;
  const c = result.clearance;
  return buildCsv(
    ["group", "id", "label", "value", "unit", "reference"],
    [
      ["taper", "mean_wall_taper_deg", "Mean single axial-wall taper", m.meanWallTaperDeg, "deg", "5-10 deg"],
      ["taper", "total_occlusal_convergence_deg", "Total occlusal convergence (TOC)", m.totalOcclusalConvergenceDeg, "deg", `${result.settings.idealTocMinDeg}-${result.settings.idealTocMaxDeg} deg`],
      ["undercut", "undercut_area_mm2", "Undercut surface area (draft < -0.5 deg)", m.undercutAreaMm2, "mm2", "0 mm2"],
      ["undercut", "undercut_pct", "Undercut share of axial wall", m.undercutPct, "%", "0%"],
      ["undercut", "worst_undercut_deg", "Most negative undercut angle", m.worstUndercutDeg, "deg", ">= 0 deg"],
      ["clearance", "min_occlusal_clearance_mm", "Minimum occlusal clearance", c.minClearanceMm ?? "", "mm", `>= ${result.settings.minClearanceMm} mm`],
      ["clearance", "mean_occlusal_clearance_mm", "Mean occlusal clearance", c.meanClearanceMm ?? "", "mm", `>= ${result.settings.minClearanceMm} mm`],
      ["clearance", "insufficient_reduction_pct", "Occlusal area below min clearance", c.insufficientReductionPct ?? "", "%", "0%"],
    ],
  );
}

export function buildPrepCheckerReportJson(result, inputs) {
  return buildProvenanceReport({
    app: APP.id,
    version: APP.version,
    inputs,
    parameters: result.settings,
    results: {
      pathAxis: result.pathAxis,
      metrics: result.metrics,
      quadrants: result.quadrants,
      clearance: result.clearance,
      warnings: result.warnings,
    },
  });
}
